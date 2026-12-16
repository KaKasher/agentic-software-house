# Warehouse end-of-day report

Build a Python 3 standard-library CLI for the warehouse supervisor. `python3 warehouse_report.py DAY.json` reads one UTF-8 JSON document with four top-level arrays and prints a JSON object with the four report sections. SKU strings are nonempty. Every numeric input must be an integer, excluding booleans. Required fields must be present. Empty arrays yield empty section objects. A malformed record must produce a diagnostic naming its section on stderr, exit with status 2 and leave stdout empty. A valid input exits 0.

Four colleagues can begin independently. Each owns one module. Every module exposes `summarize(rows: list) -> dict`, imports only the standard library, and raises `ValueError` for malformed records. A SKU can appear on multiple rows.

| Input and output section | Module | Input row and report rule |
| --- | --- | --- |
| `receipts` | `receipts.py` | `sku`, `quantity` (positive). Return `{sku: total_received}`. |
| `shipments` | `shipments.py` | `sku`, `ordered` (positive), `shipped` (0 through `ordered`). Return `{sku: {"shipped": total_shipped, "backordered": total_ordered_minus_shipped}}`. |
| `damage` | `damage.py` | `sku`, `reason` (nonempty string), `quantity` (positive). Return `{sku: {reason: total_damaged}}`. |
| `counts` | `counts.py` | `sku`, `expected`, `counted` (both nonnegative). Return `{sku: total_counted_minus_total_expected}` and omit zero discrepancies. |

The fifth task wires the four modules together and handles file, JSON and validation errors. The CLI must reject unreadable files, invalid UTF-8, malformed JSON, non-object documents and missing or non-array sections with a diagnostic on stderr, exit status 2 and empty stdout. Keep the same tasks at every worker count.

Workers implement production code only. The final reviewer handles all project testing. Preserve any supplied regression tests unchanged.
