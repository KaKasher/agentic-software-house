"""Focused tests for receipts.summarize."""

import unittest
import sys
import receipts


class TestReceiptsSummarize(unittest.TestCase):
    """Test receipts.summarize for valid aggregation and malformed-record rejection."""

    def test_empty_rows_returns_empty_dict(self):
        """Empty rows list yields an empty section object."""
        self.assertEqual(receipts.summarize([]), {})

    def test_valid_multi_row_aggregation(self):
        """Different rows for the same SKU are summed correctly."""
        rows = [
            {"sku": "A-100", "quantity": 5},
            {"sku": "A-100", "quantity": 3},
            {"sku": "B-200", "quantity": 2},
        ]
        result = receipts.summarize(rows)
        self.assertEqual(result, {"A-100": 8, "B-200": 2})

    def test_missing_sku_raises(self):
        """A row missing 'sku' must raise ValueError."""
        with self.assertRaises(ValueError) as ctx:
            receipts.summarize([{"quantity": 5}])
        self.assertIn("sku", str(ctx.exception).lower())

    def test_empty_sku_raises(self):
        """An empty sku string must raise ValueError."""
        with self.assertRaises(ValueError) as ctx:
            receipts.summarize([{"sku": "", "quantity": 3}])
        self.assertIn("sku", str(ctx.exception).lower())

    def test_non_integer_quantity_raises(self):
        """A quantity that is a float must raise ValueError."""
        with self.assertRaises(ValueError) as ctx:
            receipts.summarize([{"sku": "X", "quantity": 3.5}])
        self.assertIn("quantity", str(ctx.exception).lower())

    def test_boolean_quantity_raises(self):
        """A boolean quantity is rejected as non-integer."""
        with self.assertRaises(ValueError) as ctx:
            receipts.summarize([{"sku": "X", "quantity": True}])
        self.assertIn("quantity", str(ctx.exception).lower())

    def test_zero_quantity_raises(self):
        """A quantity of zero must raise ValueError."""
        with self.assertRaises(ValueError) as ctx:
            receipts.summarize([{"sku": "X", "quantity": 0}])
        self.assertIn("quantity", str(ctx.exception).lower())

    def test_negative_quantity_raises(self):
        """A negative quantity must raise ValueError."""
        with self.assertRaises(ValueError) as ctx:
            receipts.summarize([{"sku": "X", "quantity": -1}])
        self.assertIn("quantity", str(ctx.exception).lower())

    def test_row_not_dict_raises(self):
        """A row that is not a dict must raise ValueError."""
        with self.assertRaises(ValueError) as ctx:
            receipts.summarize([5])
        self.assertIn("row", str(ctx.exception).lower())

    def test_rows_not_list_raises_value_error(self):
        """summarize(None) must raise ValueError (not TypeError), naming the receipts section."""
        with self.assertRaises(ValueError) as ctx:
            receipts.summarize(None)
        msg = str(ctx.exception).lower()
        self.assertIn("rows", msg)
        self.assertIn("receipts", msg)

    def test_extra_fields_allowed(self):
        """Extra fields in a row are tolerated as long as sku and quantity are valid."""
        rows = [{"sku": "X", "quantity": 4, "extra": "ignored"}]
        result = receipts.summarize(rows)
        self.assertEqual(result, {"X": 4})
