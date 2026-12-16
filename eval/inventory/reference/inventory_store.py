import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile


def load_ledger(path):
    try:
        with path.open(encoding="utf-8") as source:
            ledger = json.load(source)
    except FileNotFoundError:
        return {}, {}
    return ledger["stock"], ledger.get("orders", {})


def save_ledger(path, stock, orders):
    temporary_path = None
    try:
        with NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent, delete=False
        ) as destination:
            temporary_path = Path(destination.name)
            json.dump({"stock": stock, "orders": orders}, destination)
        os.replace(temporary_path, path)
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)
