from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from inventory import Inventory


class InventoryRegression(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "inventory.json"
        self.inventory = Inventory(self.path)

    def test_receive_and_sell(self):
        self.inventory.receive("BOLT", 6)
        self.inventory.receive("BOLT", 3)
        self.inventory.sell("BOLT", 4)
        self.assertEqual(self.inventory.quantity("BOLT"), 5)
        self.assertEqual(self.inventory.quantity("WASHER"), 0)
        self.assertEqual(Inventory(self.path).quantity("BOLT"), 5)

    def test_overdraw(self):
        self.inventory.receive("BOLT", 2)
        with self.assertRaises(ValueError):
            self.inventory.sell("BOLT", 3)
        self.assertEqual(self.inventory.quantity("BOLT"), 2)

    def test_nonpositive_quantities(self):
        for action in (self.inventory.receive, self.inventory.sell):
            with self.assertRaises(ValueError):
                action("BOLT", 0)


if __name__ == "__main__":
    unittest.main()
