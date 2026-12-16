import argparse
import csv
import sys

from inputs import InputError, read_ledger, read_processor


REPORT_COLUMNS = (
    "order_id",
    "currency",
    "ledger_cents",
    "processor_cents",
    "difference_cents",
    "status",
)


def report_rows(ledger, processor):
    for key in sorted(ledger.keys() | processor.keys()):
        ledger_cents = ledger.get(key)
        processor_cents = processor.get(key)
        difference = None
        if ledger_cents is None:
            status = "processor_only"
        elif processor_cents is None:
            status = "ledger_only"
        else:
            difference = processor_cents - ledger_cents
            status = "amount_mismatch" if difference else "matched"
        yield (*key, ledger_cents, processor_cents, difference, status)


def main():
    parser = argparse.ArgumentParser(description="Reconcile a ledger with processor events.")
    parser.add_argument("--ledger", required=True)
    parser.add_argument("--processor", required=True)
    args = parser.parse_args()

    source = "ledger"
    try:
        ledger = read_ledger(args.ledger)
        source = "processor"
        processor = read_processor(args.processor)
    except (OSError, UnicodeError, csv.Error, InputError) as error:
        print(f"{source}: {error}", file=sys.stderr)
        return 2

    sys.stdout.reconfigure(encoding="utf-8", newline="")
    writer = csv.writer(sys.stdout, lineterminator="\n", quoting=csv.QUOTE_ALL)
    # QUOTE_ALL also protects carriage returns embedded inside IDs.
    writer.writerow(REPORT_COLUMNS)
    writer.writerows(report_rows(ledger, processor))
    return 0


if __name__ == "__main__":
    sys.exit(main())
