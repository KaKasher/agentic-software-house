import csv
import re
from collections import defaultdict


LEDGER_COLUMNS = ("order_id", "currency", "amount")
PROCESSOR_COLUMNS = ("event_id", "order_id", "currency", "kind", "state", "amount_cents")
LEDGER_AMOUNT = re.compile(r"-?[0-9]{1,12}\.[0-9]{2}")
PROCESSOR_AMOUNT = re.compile(r"[0-9]{1,14}")
CURRENCY = re.compile(r"[A-Z]{3}")


class InputError(ValueError):
    pass


def read_rows(path, columns):
    with open(path, encoding="utf-8-sig", newline="") as stream:
        reader = csv.reader(stream, strict=True)
        header = next((row for row in reader if row), [])
        if sorted(header) != sorted(columns):
            raise InputError("invalid header")

        for row in reader:
            if not row:
                continue
            if len(row) != len(header):
                raise InputError(f"line {reader.line_num} has the wrong field count")
            yield reader.line_num, dict(zip(header, row))


def read_key(row, line):
    order_id = row["order_id"]
    currency = row["currency"]
    if not order_id.strip() or not CURRENCY.fullmatch(currency):
        raise InputError(f"line {line} has an invalid order ID or currency")
    return order_id, currency


def read_ledger(path):
    amounts = {}
    for line, row in read_rows(path, LEDGER_COLUMNS):
        key = read_key(row, line)
        amount = row["amount"]
        if key in amounts:
            raise InputError(f"line {line} repeats a ledger key")
        if not LEDGER_AMOUNT.fullmatch(amount):
            raise InputError(f"line {line} has an invalid ledger amount")
        amounts[key] = int(amount.replace(".", ""))
    return amounts


def read_processor(path):
    amounts = defaultdict(int)
    event_ids = set()
    for line, row in read_rows(path, PROCESSOR_COLUMNS):
        key = read_key(row, line)
        event_id = row["event_id"]
        kind = row["kind"]
        state = row["state"]
        amount = row["amount_cents"]
        if not event_id.strip() or event_id in event_ids:
            raise InputError(f"line {line} has a blank or repeated event ID")
        if kind not in ("capture", "refund") or state not in ("posted", "pending"):
            raise InputError(f"line {line} has an invalid event kind or state")
        if not PROCESSOR_AMOUNT.fullmatch(amount):
            raise InputError(f"line {line} has an invalid processor amount")

        event_ids.add(event_id)
        if state == "posted":
            cents = int(amount)
            amounts[key] += cents if kind == "capture" else -cents
    return amounts
