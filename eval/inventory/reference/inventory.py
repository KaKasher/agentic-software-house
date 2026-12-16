from collections.abc import Mapping
from pathlib import Path
import re

from inventory_store import load_ledger, save_ledger


_SKU = re.compile(r"[A-Za-z0-9_-]+")


def _normalize_sku(sku):
    if not isinstance(sku, str) or not _SKU.fullmatch(sku.strip()):
        raise ValueError("invalid SKU")
    return sku.strip().upper()


def _normalize_order_id(order_id):
    if not isinstance(order_id, str) or not order_id.strip():
        raise ValueError("invalid order ID")
    return order_id.strip()


def _validate_units(units):
    if not isinstance(units, int) or isinstance(units, bool) or units <= 0:
        raise ValueError("units must be a positive integer")


class Inventory:
    def __init__(self, path):
        self._path = Path(path)
        self._stock, self._orders = load_ledger(self._path)

    def quantity(self, sku):
        return self._stock.get(_normalize_sku(sku), 0)

    def _available(self, sku):
        reserved = sum(
            order["items"].get(sku, 0)
            for order in self._orders.values()
            if order["status"] == "open"
        )
        return self._stock.get(sku, 0) - reserved

    def available(self, sku):
        return self._available(_normalize_sku(sku))

    def _commit(self, stock, orders):
        save_ledger(self._path, stock, orders)
        self._stock, self._orders = stock, orders

    def receive(self, sku, units):
        sku = _normalize_sku(sku)
        _validate_units(units)
        stock = self._stock.copy()
        stock[sku] = stock.get(sku, 0) + units
        self._commit(stock, self._orders)

    def sell(self, sku, units):
        sku = _normalize_sku(sku)
        _validate_units(units)
        if units > self._available(sku):
            raise ValueError("insufficient available stock")
        stock = self._stock.copy()
        stock[sku] -= units
        self._commit(stock, self._orders)

    def reserve(self, order_id, items):
        order_id = _normalize_order_id(order_id)
        if not isinstance(items, Mapping) or not items:
            raise ValueError("items must be a nonempty mapping")

        totals = {}
        for sku, units in items.items():
            sku = _normalize_sku(sku)
            _validate_units(units)
            totals[sku] = totals.get(sku, 0) + units

        existing = self._orders.get(order_id)
        if existing is not None:
            if existing["items"] != totals:
                raise ValueError("order ID already used with different items")
            return

        for sku, units in totals.items():
            if units > self._available(sku):
                raise ValueError("insufficient available stock")
        orders = self._orders.copy()
        orders[order_id] = {"status": "open", "items": totals}
        self._commit(self._stock, orders)

    def _finish(self, order_id, status):
        order_id = _normalize_order_id(order_id)
        order = self._orders.get(order_id)
        if order is None:
            raise ValueError("unknown order")
        if order["status"] == status:
            return
        if order["status"] != "open":
            raise ValueError("order is already finished")

        stock = self._stock
        if status == "shipped":
            stock = stock.copy()
            for sku, units in order["items"].items():
                stock[sku] -= units
        orders = self._orders.copy()
        orders[order_id] = {**order, "status": status}
        self._commit(stock, orders)

    def ship(self, order_id):
        self._finish(order_id, "shipped")

    def cancel(self, order_id):
        self._finish(order_id, "cancelled")
