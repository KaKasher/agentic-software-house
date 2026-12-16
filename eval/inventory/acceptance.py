import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest


sys.dont_write_bytecode = True
sys.path.insert(0, str(Path.cwd()))
from inventory import Inventory


class InventoryAcceptance(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "inventory.json"
        self.inventory = Inventory(self.path)

    def test_existing_stock_and_normalized_commands(self):
        self.assertFalse(self.path.exists())
        self.assertEqual(self.inventory.quantity(" unknown "), 0)
        self.assertEqual(self.inventory.available(" unknown "), 0)
        with self.assertRaises(ValueError):
            self.inventory.sell(" unknown ", 1)
        self.assertFalse(self.path.exists())
        self.path.write_text('{"stock": {"BOLT": 6}}', encoding="utf-8")
        inventory = Inventory(str(self.path))
        self.assertEqual(inventory.quantity(" bolt "), 6)
        self.assertIsNone(inventory.sell(" bolt ", 2))
        self.assertIsNone(inventory.receive("Bolt", 3))
        self.assertEqual(Inventory(self.path).quantity("BOLT"), 7)
        unchanged = self.path.read_bytes()
        for sku, units in ((None, 1), ("bad sku", 1), ("", 1), ("BOLT", True)):
            with self.subTest(sku=sku, units=units):
                with self.assertRaises(ValueError):
                    inventory.receive(sku, units)
        self.assertEqual(self.path.read_bytes(), unchanged)

    def test_reserve_then_ship_across_reload(self):
        self.inventory.receive("BOLT", 6)
        self.inventory.receive("NUT", 2)
        lines = {" bolt ": 2, "BOLT": 3, "Nut": 2}
        self.assertIsNone(self.inventory.reserve(" order-1 ", lines))
        inventory = Inventory(self.path)
        self.assertEqual(inventory.quantity("bolt"), 6)
        self.assertEqual(inventory.available("bolt"), 1)
        self.assertEqual(inventory.available("nut"), 0)
        with self.assertRaises(ValueError):
            inventory.sell("BOLT", 2)
        inventory.sell("bolt", 1)
        self.assertIsNone(inventory.reserve("order-1", {"BOLT": 5, "NUT": 2}))
        self.assertIsNone(inventory.ship(" order-1 "))
        self.assertEqual(inventory.quantity("bolt"), 0)
        self.assertEqual(inventory.quantity("nut"), 0)
        inventory = Inventory(self.path)
        self.assertIsNone(inventory.ship("order-1"))
        with self.assertRaises(ValueError):
            inventory.cancel("order-1")

    def test_cancel_and_rejected_batch_leave_expected_state(self):
        inventory = self.inventory
        inventory.receive("A", 4)
        with self.assertRaises(ValueError):
            inventory.reserve("order", {"A": 3, "B": 1})
        self.assertEqual(inventory.available("A"), 4)
        inventory.reserve("order", {"A": 4})
        with self.assertRaises(ValueError):
            inventory.reserve("order", {"A": 3})
        self.assertIsNone(inventory.cancel("order"))
        inventory = Inventory(self.path)
        self.assertEqual(inventory.available("A"), 4)
        os.utime(self.path, (1_600_000_000, 1_600_000_000))
        timestamp = self.path.stat().st_mtime_ns
        contents = self.path.read_bytes()
        self.assertIsNone(inventory.cancel("order"))
        self.assertIsNone(inventory.reserve("order", {"a": 4}))
        with self.assertRaises(ValueError):
            inventory.ship("order")
        self.assertEqual(self.path.stat().st_mtime_ns, timestamp)
        self.assertEqual(self.path.read_bytes(), contents)


if __name__ == "__main__":
    unittest.main(verbosity=2)
