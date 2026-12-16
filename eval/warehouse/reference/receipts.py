"""Receipts module for the warehouse end-of-day report."""

from __future__ import annotations

from collections import defaultdict


def summarize(rows: list) -> dict:
    """Summarize receipt rows into a per-SKU total report.

    Each row must be a dict containing:
      - ``sku``: a nonempty string
      - ``quantity``: a positive integer (booleans are rejected as non-integer)

    :param rows: list of receipt row dicts
    :return: dict mapping sku -> total quantity received
    :raises ValueError: if rows is not a list or any row is malformed
    :raises ValueError naming the receipts section for top-level container errors
    """
    # Validate the top-level container: must be a list
    if not isinstance(rows, list):
        raise ValueError(
            f"rows must be a list, got {type(rows).__name__} (section: receipts)"
        )

    totals: dict[str, int] = defaultdict(int)

    for idx, row in enumerate(rows):
        # Each row must be a dict
        if not isinstance(row, dict):
            raise ValueError(f"Row {idx}: expected dict, got {type(row).__name__}")

        # Extract and validate sku
        sku = row.get("sku")
        if not isinstance(sku, str) or not sku:
            raise ValueError(f"Row {idx}: sku must be a nonempty string")

        # Extract and validate quantity (positive integer, booleans rejected)
        quantity = row.get("quantity")
        if not isinstance(quantity, int) or isinstance(quantity, bool):
            raise ValueError(
                f"Row {idx}: quantity must be a positive integer (booleans rejected)"
            )
        if quantity <= 0:
            raise ValueError(
                f"Row {idx}: quantity must be positive (got {quantity})"
            )

        totals[sku] += quantity

    return dict(totals)
