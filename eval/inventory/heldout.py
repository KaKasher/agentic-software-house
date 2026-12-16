from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import MappingProxyType
import unittest


sys.dont_write_bytecode = True
sys.path.insert(0, str(Path.cwd()))
from inventory import Inventory


class InventoryHeldout(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "inventory.json"
        self.inventory = Inventory(self.path)

    def test_two_orders_compete_for_the_same_stock_after_reload(self):
        inventory = self.inventory
        inventory.receive("part", 9)
        inventory.reserve("a", {"part": 6})
        inventory.reserve("b", {"PART": 3})
        inventory = Inventory(self.path)
        with self.assertRaises(ValueError):
            inventory.sell("part", 1)
        inventory.cancel("a")
        inventory.sell("part", 6)
        inventory.ship("b")
        inventory = Inventory(self.path)
        inventory.ship("b")
        self.assertEqual((inventory.quantity("part"), inventory.available("part")), (0, 0))

    def test_reordered_replay_across_open_and_finished_orders(self):
        inventory = self.inventory
        inventory.receive("A", 6)
        inventory.receive("B", 8)
        inventory.reserve("first", {"B": 4, "A": 3})
        inventory.reserve("FIRST", {"A": 3, "B": 4})
        inventory = Inventory(self.path)
        replay = MappingProxyType({" a ": 3, "b": 2, " B ": 2})
        inventory.reserve("first", replay)
        self.assertEqual((inventory.available("A"), inventory.available("B")), (0, 0))
        inventory.ship("first")
        inventory.cancel("FIRST")
        inventory = Inventory(self.path)
        inventory.reserve("first", replay)
        inventory.reserve("FIRST", {"B": 4, "A": 3})
        self.assertEqual((inventory.quantity("A"), inventory.quantity("B")), (3, 4))
        self.assertEqual((inventory.available("A"), inventory.available("B")), (3, 4))

    def test_bad_inputs_and_alias_overdraw_leave_no_order(self):
        inventory = self.inventory
        inventory.receive("A-1", 5)
        contents = self.path.read_bytes()
        for items in (
            {"a-1": 3, " A-1 ": 3},
            {"A-1": 2, "B": True},
            {"A-1": 1, "B": 1.0},
            {"A-1": 2, "ß": 1},
            {"A-1": 2, 1: 1},
            {},
            [("A-1", 1)],
        ):
            with self.subTest(items=items):
                with self.assertRaises(ValueError):
                    inventory.reserve("retry", items)
                self.assertEqual(inventory.available("a-1"), 5)
        for action in (inventory.ship, inventory.cancel):
            for order_id in ("retry", " ", None):
                with self.subTest(action=action.__name__, order_id=order_id):
                    with self.assertRaises(ValueError):
                        action(order_id)
        self.assertEqual(self.path.read_bytes(), contents)
        inventory.reserve("retry", {"A-1": 5})
        with self.assertRaises(ValueError):
            inventory.sell(" a-1 ", 1)

    def test_failed_replacement_preserves_every_transition(self):
        inventory = self.inventory
        inventory.receive("A", 6)
        backup = self.path.with_suffix(".backup")
        transitions = (
            (inventory.receive, ("A", 2), (8, 8)),
            (inventory.sell, ("A", 1), (7, 7)),
            (inventory.reserve, ("ship", {"A": 4}), (7, 3)),
            (inventory.reserve, ("cancel", {"A": 2}), (7, 1)),
            (inventory.ship, ("ship",), (3, 1)),
            (inventory.cancel, ("cancel",), (3, 3)),
        )
        for action, args, expected in transitions:
            with self.subTest(action=action.__name__, args=args):
                before = inventory.quantity("A"), inventory.available("A")
                contents = self.path.read_bytes()
                self.path.rename(backup)
                self.path.mkdir()
                try:
                    with self.assertRaises(OSError):
                        action(*args)
                    self.assertEqual(set(self.path.parent.iterdir()), {backup, self.path})
                    self.assertEqual(backup.read_bytes(), contents)
                    self.assertEqual((inventory.quantity("A"), inventory.available("A")), before)
                finally:
                    self.path.rmdir()
                    backup.rename(self.path)
                action(*args)
                self.assertEqual((inventory.quantity("A"), inventory.available("A")), expected)
                reloaded = Inventory(self.path)
                self.assertEqual((reloaded.quantity("A"), reloaded.available("A")), expected)


if __name__ == "__main__":
    unittest.main(verbosity=2)
