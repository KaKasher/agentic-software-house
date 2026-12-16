import json


def load_stock(path):
    if not path.exists():
        return {}
    with path.open(encoding="utf-8") as source:
        return json.load(source)["stock"]


def save_stock(path, stock):
    with path.open("w", encoding="utf-8") as destination:
        json.dump({"stock": stock}, destination)
