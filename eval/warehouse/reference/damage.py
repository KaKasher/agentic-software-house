"""damage.py — Warehouse damage module.

Exposes `summarize(rows: list) -> dict` which aggregates damage records
into `{sku: {reason: total_damaged}}`.

Each row must be a dict with:
  - sku: nonempty string (booleans rejected)
  - reason: nonempty string (booleans rejected)
  - quantity: positive integer (booleans rejected)

Raises `ValueError` for any malformed record. Empty rows list returns {}.
Imports only the standard library.
"""

from typing import Any, Dict, List, Union


def summarize(rows: list) -> dict:
    """Aggregate damage rows into a structured report dict.

    Args:
        rows: List of dicts, each expected to contain ``sku``, ``reason``, and
              ``quantity``. Malformed rows raise ``ValueError``.

    Returns:
        A dict mapping sku -> {reason: total_damaged}, summing quantity per
        (sku, reason) pair. An empty ``rows`` yields an empty dict.
    """
    if not isinstance(rows, list):
        raise ValueError("rows must be a list")

    report: Dict[str, Dict[str, int]] = {}

    for idx, row in enumerate(rows):
        # Each row must be a dict
        if not isinstance(row, dict):
            raise ValueError(f"Row {idx}: expected dict, got {type(row).__name__}")

        # --- sku: nonempty string, booleans rejected ---
        sku = row.get("sku")
        if not isinstance(sku, str) or not sku:
            raise ValueError(
                f"Row {idx}: sku must be a nonempty string, got {sku!r} "
                f"(type {type(sku).__name__})"
            )

        # --- reason: nonempty string, booleans rejected ---
        reason = row.get("reason")
        if not isinstance(reason, str) or not reason:
            raise ValueError(
                f"Row {idx}: reason must be a nonempty string, got {reason!r} "
                f"(type {type(reason).__name__})"
            )

        # --- quantity: positive integer, booleans rejected ---
        quantity = row.get("quantity")
        if isinstance(quantity, bool) or not isinstance(quantity, int):
            raise ValueError(
                f"Row {idx}: quantity must be an integer (not bool), "
                f"got {quantity!r} (type {type(quantity).__name__})"
            )
        if quantity <= 0:
            raise ValueError(
                f"Row {idx}: quantity must be positive, got {quantity}"
            )

        # Aggregate into the report
        sku_entry = report.setdefault(sku, {})
        sku_entry[reason] = sku_entry.get(reason, 0) + quantity

    return report
