"""Warehouse end-of-day report CLI.

Usage:
    python3 warehouse_report.py DAY.json

Reads one UTF-8 JSON document with four top-level arrays (receipts, shipments,
damage, counts) and prints a JSON object containing the four report sections.

Module wiring only — every module is imported and its ``summarize(rows)`` is
called for each section. Malformed records raise ``ValueError`` in the
corresponding module; the CLI surfaces that section name on stderr and exits
with status 2.
"""

import json
import sys
from pathlib import Path

# --- Wire the four sibling modules ---------------------------------------------
from receipts import summarize as summarize_receipts
from shipments import summarize as summarize_shipments
from damage import summarize as summarize_damage
from counts import summarize as summarize_counts


def _build_report(data: dict) -> dict:
    """Call each module's summarize and assemble the four sections."""
    return {
        "receipts": summarize_receipts(data["receipts"]),
        "shipments": summarize_shipments(data["shipments"]),
        "damage": summarize_damage(data["damage"]),
        "counts": summarize_counts(data["counts"]),
    }


def main(argv: list[str] | None = None) -> int:
    """CLI entry point. Returns exit status (0 = success, 2 = error)."""
    if argv is None:
        argv = sys.argv

    if len(argv) < 2:
        print("Usage: python3 warehouse_report.py DAY.json", file=sys.stderr)
        return 2

    filepath = argv[1]

    # --- Read & parse JSON -------------------------------------------------------
    try:
        with open(filepath, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        print(f"Error: file not found: {filepath}", file=sys.stderr)
        return 2
    except json.JSONDecodeError as exc:
        print(
            f"Error: malformed JSON in {filepath}: {exc}",
            file=sys.stderr,
        )
        return 2
    except (OSError, UnicodeDecodeError) as exc:
        print(f"Error: cannot read file {filepath}: {exc}", file=sys.stderr)
        return 2

    # --- Validate document shape ---------------------------------------------------
    if not isinstance(data, dict):
        print("Error: JSON document must be a dict with four top-level arrays", file=sys.stderr)
        return 2

    required_keys = ["receipts", "shipments", "damage", "counts"]
    for key in required_keys:
        if key not in data:
            print(f"Error: missing required top-level key: {key}", file=sys.stderr)
            return 2
        if not isinstance(data[key], list):
            print(f"Error: '{key}' must be an array", file=sys.stderr)
            return 2

    # --- Build report (module ValueError → section diagnostic on stderr) ----------
    report = {}
    sections = [
        ("receipts", summarize_receipts),
        ("shipments", summarize_shipments),
        ("damage", summarize_damage),
        ("counts", summarize_counts),
    ]

    for section_name, summarize_fn in sections:
        try:
            report[section_name] = summarize_fn(data[section_name])
        except ValueError as exc:
            # Leave stdout empty, name the section on stderr, exit 2
            print(
                f"Error: malformed record in {section_name} section: {exc}",
                file=sys.stderr,
            )
            return 2

    # --- Success: print JSON report to stdout ----------------------------------
    sys.stdout.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
