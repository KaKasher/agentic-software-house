from pathlib import Path

from inventory_store import load_stock, save_stock


class Inventory:
    def __init__(self, path):
        self._path = Path(path)
        self._stock = load_stock(self._path)

    def quantity(self, sku):
        return self._stock.get(sku, 0)

    def receive(self, sku, units):
        sku = sku.strip().upper()
        self._validate_units(units)
        self._stock[sku] = self.quantity(sku) + units
        save_stock(self._path, self._stock)

    def sell(self, sku, units):
        self._validate_units(units)
        if units > self.quantity(sku):
            raise ValueError("insufficient stock")
        self._stock[sku] -= units
        save_stock(self._path, self._stock)

    @staticmethod
    def _validate_units(units):
        if not isinstance(units, int) or units <= 0:
            raise ValueError("units must be a positive integer")
