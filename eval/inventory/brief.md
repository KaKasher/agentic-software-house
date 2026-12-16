# Inventory reservations

Finish the existing Python 3 standard-library inventory library in the supplied candidate directory. Keep `from inventory import Inventory` and the existing constructor and methods.

## Inventory

- `Inventory(path)` takes a string or path-like object. A missing file represents empty inventory and stays missing until the first successful change. Read existing UTF-8 ledgers of the form `{"stock": {"WIDGET": 5}}`, where keys are canonical SKUs and values are nonnegative integers. The new format is up to you. Reloading must recover stock and every order, including finished orders.
- All SKU inputs must be strings. Strip surrounding whitespace, require one or more ASCII letters, digits, underscores or hyphens, and uppercase the result. Quantities supplied to commands must be positive integers, excluding booleans. Invalid inputs raise `ValueError`.
- `quantity(sku)` reports units on hand. `available(sku)` reports units on hand minus units reserved across open orders. Both return zero for an unknown valid SKU.
- `receive(sku, units)` adds units on hand. `sell(sku, units)` removes units on hand and raises `ValueError` if units exceed availability.

## Orders

An order ID is a nonempty string after stripping surrounding whitespace. IDs are case-sensitive. Each mutating method returns `None` on success, including retries.

- `reserve(order_id, items)` takes a nonempty mapping of SKU to units. Validate each line, sum units for keys that normalize to the same SKU, and create an open order only if every total is available. The operation leaves units on hand unchanged. If the ID already exists, an equivalent normalized mapping is a successful no-op regardless of line order or order state. A different mapping raises `ValueError`. Replay is checked before availability.
- `ship(order_id)` changes an open order to shipped, removes its units from stock, and ends its reservations. Shipping an already shipped order is a no-op. A cancelled or unknown order raises `ValueError`.
- `cancel(order_id)` changes an open order to cancelled and ends its reservations. Cancelling an already cancelled order is a no-op. A shipped or unknown order raises `ValueError`.

## Durability

Each successful change persists before returning. Rejected operations and successful no-ops leave memory and the ledger file untouched. Write each change to a temporary file in the ledger's directory and publish it with `os.replace`. If writing or replacement fails, propagate the I/O error, clean up the temporary file, and leave the ledger and the live instance unchanged so the caller can retry. Assume a single writer, an existing parent directory, and valid ledger files.

Workers implement production code only. The final reviewer handles all project testing. Preserve any supplied regression tests unchanged.
