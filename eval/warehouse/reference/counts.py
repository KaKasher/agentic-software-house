"""Warehouse counts module.

Exposes ``summarize(rows: list) -> dict`` for the counts section of the
warehouse end-of-day report.

Each row is a dict with:
  - ``sku``: nonempty string
  - ``expected``: integer >= 0 (booleans rejected)
  - ``counted``: integer >= 0 (booleans rejected)

Returns ``{sku: total_counted_minus_total_expected}`` per SKU, omitting
skus whose net discrepancy is zero. Empty input yields an empty dict.

Raises ValueError for any malformed record or non-list rows argument.
"""

from __future__ import annotations

from typing import Any


# ── public API ────────────────────────────────────────────────────────────


def summarize(rows: list) -> dict:
    """Aggregate counted-versus-expected discrepancies per SKU.

    Args:
        rows: A list of dicts, each with keys ``sku``, ``expected`` and
              ``counted``. Must be a list; non-list values raise ValueError.

    Returns:
        Dict mapping SKU to total counted minus total expected. Zero
        discrepancies are omitted.

    Raises:
        ValueError: If rows is not a list, or if any row is malformed —
                    missing/empty sku, non-string sku, non-integer
                    expected/counted, booleans, or negative values.
    """
    # ── validate top-level argument ──────────────────────────────────────
    if not isinstance(rows, list):
        raise ValueError(
            f"rows must be a list, got {type(rows).__name__} "
            f"(value={rows!r})"
        )

    # ── early return for empty input ─────────────────────────────────────
    if not rows:
        return {}

    # ── aggregate per SKU ──────────────────────────────────────────────────
    totals: dict[str, int] = {}

    for row_index, row in enumerate(rows):
        # Every row must be a dict
        if not isinstance(row, dict):
            raise ValueError(f"Row {row_index}: expected dict, got {type(row).__name__}")

        sku = row.get("sku")
        expected = row.get("expected")
        counted = row.get("counted")

        # ── validate sku ──────────────────────────────────────────────────
        if not isinstance(sku, str) or not sku:
            raise ValueError(
                f"Row {row_index}: sku must be a nonempty string, "
                f"got {type(sku).__name__} (value={sku!r})"
            )

        # ── validate expected (non-boolean integer >= 0) ───────────────
        if not isinstance(expected, int) or isinstance(expected, bool):
            raise ValueError(
                f"Row {row_index}: expected must be a non-boolean integer "
                f">= 0, got {type(expected).__name__} (value={expected!r})"
            )
        if expected < 0:
            raise ValueError(
                f"Row {row_index}: expected must be >= 0, got {expected}"
            )

        # ── validate counted (non-boolean integer >= 0) ───────────────
        if not isinstance(counted, int) or isinstance(counted, bool):
            raise ValueError(
                f"Row {row_index}: counted must be a non-boolean integer "
                f">= 0, got {type(counted).__name__} (value={counted!r})"
            )
        if counted < 0:
            raise ValueError(
                f"Row {row_index}: counted must be >= 0, got {counted}"
            )

        # ── accumulate totals per SKU ─────────────────────────────────────
        totals[sku] = totals.get(sku, 0)
        totals[sku] += counted
        totals[sku] -= expected

    # ── return result, omitting zero discrepancies ─────────────────────────
    return {sku: diff for sku, diff in totals.items() if diff != 0}
