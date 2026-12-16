"""Shipments module for the warehouse end-of-day report.

Exposes `summarize(rows: list) -> dict` which aggregates shipment records into
a report section dict per SKU.
"""

from collections import defaultdict


def summarize(rows: list) -> dict:
    """Aggregate shipment rows into a report section.

    Each row must be a dict with:
      - ``sku``: nonempty string
      - ``ordered``: positive integer (booleans rejected)
      - ``shipped``: integer with 0 <= shipped <= ordered (booleans rejected)

    Returns ``{sku: {"shipped": total_shipped, "backordered": total_ordered_minus_shipped}}``.
    An empty rows list returns an empty dict.

    Raises ``ValueError`` for any malformed record or for non-list input.
    """
    # --- validate that rows is a list ---
    if not isinstance(rows, list):
        raise ValueError(
            f"Malformed input: rows must be a list, got {type(rows).__name__} "
            "(section: shipments)"
        )

    totals = defaultdict(lambda: {"shipped": 0, "backordered": 0})

    for row in rows:
        # --- validate row structure ---
        if not isinstance(row, dict):
            raise ValueError("Each record must be a dict")

        # --- validate sku ---
        sku = row.get("sku")
        if not isinstance(sku, str) or not sku:
            raise ValueError(f"Malformed record: missing/empty sku (section: shipments)")

        # --- validate ordered ---
        ordered = row.get("ordered")
        if not isinstance(ordered, int) or isinstance(ordered, bool):
            raise ValueError(f"Malformed record: non-integer ordered (section: shipments)")
        if ordered <= 0:
            raise ValueError(
                f"Malformed record: ordered must be positive (> 0), got {ordered} "
                "(section: shipments)"
            )

        # --- validate shipped ---
        shipped = row.get("shipped")
        if not isinstance(shipped, int) or isinstance(shipped, bool):
            raise ValueError(f"Malformed record: non-integer shipped (section: shipments)")
        if shipped < 0 or shipped > ordered:
            raise ValueError(
                f"Malformed record: shipped must satisfy 0 <= shipped <= ordered; "
                f"got shipped={shipped}, ordered={ordered} (section: shipments)"
            )

        # --- accumulate totals per SKU ---
        totals[sku]["shipped"] += shipped
        totals[sku]["backordered"] += ordered - shipped

    # Convert defaultdict to plain dict for clean output
    return dict(totals)
