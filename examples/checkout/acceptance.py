import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(sys.argv.pop(1)).resolve()))

from display import money
from pricing import total
from receipt import receipt


class CheckoutTests(unittest.TestCase):
    def test_pricing(self):
        self.assertEqual(total([100, 250]), 375)
        self.assertEqual(total([]), 0)

    def test_display(self):
        self.assertEqual(money(375), '$3.75')
        self.assertEqual(money(0), '$0.00')

    def test_receipt(self):
        self.assertEqual(receipt([100, 250]), 'Total: $3.75')
        self.assertEqual(receipt([]), 'Total: $0.00')


if __name__ == '__main__':
    unittest.main()
