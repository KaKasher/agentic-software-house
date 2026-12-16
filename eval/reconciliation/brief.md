# Reconcile a ledger with processor events

Build a Python 3 CLI using the standard library. From the project root, run:

```sh
python3 reconcile.py --ledger PATH --processor PATH
```

The ledger is a snapshot of expected net amounts. The processor export is an unordered list of events, which may include several captures and refunds for the same order. Normalize each source before comparing them. The file layout, internal interfaces, and implementation are up to you.

## Input

Both files are UTF-8 CSV with an optional leading BOM and a required header. Use the comma-separated dialect and quoting rules of Python's strict CSV reader. Accept LF and CRLF and columns in any order. Each header must contain exactly the listed columns once. Ignore empty CSV records. Every other record must have the header's field count and satisfy all field rules.

| File | Columns and rules |
| --- | --- |
| Ledger | `order_id,currency,amount`. The amount is fixed-point decimal with an optional leading minus, 1–12 digits before the decimal point, and exactly two after it. Each `(order_id, currency)` pair may appear once. |
| Processor | `event_id,order_id,currency,kind,state,amount_cents`. Each event ID must be globally unique. Kind is `capture` or `refund`. State is `posted` or `pending`. The amount is an unsigned integer of 1–14 digits. |

IDs must contain at least one non-whitespace character. Preserve their text exactly. Currency is exactly three uppercase ASCII letters. All amount digits are ASCII and leading zeroes are allowed. Validate pending events too, including event ID uniqueness. After validation, exclude pending events from the comparison. Sum posted captures and subtract posted refunds using integer cents. A key with any posted event is present even when its net is zero.

## Output

Write UTF-8 CSV to stdout with LF record endings and this header:

```csv
order_id,currency,ledger_cents,processor_cents,difference_cents,status
```

Include one row per key in the union of ledger and posted processor keys, sorted by order ID then currency in Python string order. Output cents as plain base-10 integers. When both sides exist, the difference is processor minus ledger and the status is `matched` for zero or `amount_mismatch` otherwise. When only one side exists, leave the missing amount and difference blank, and use `ledger_only` or `processor_only` as appropriate.

Exit 0 for a valid comparison, including discrepancies or empty data. Leave stderr empty. For a missing or unreadable file, invalid UTF-8, or invalid CSV input, exit 2, leave stdout empty, and print a diagnostic to stderr starting with `ledger:` or `processor:` for the failing source. If both files are invalid, either source may be reported.

Workers implement production code only. The final reviewer handles all project testing. Preserve any supplied regression tests unchanged.
