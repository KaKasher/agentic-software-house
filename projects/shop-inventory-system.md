# Shop inventory system

Create a shop inventory system for our three hardware stores. We need to answer two questions at the counter: how many units can I promise today, and where did the rest go?

Give clerks a barcode search and a stock card by store. Record supplier deliveries, sales, customer holds, returns and stock counts. A carton may contain twelve saleable units. Receiving two cartons adds twenty-four units to the store that signed for them. Managers maintain pack sizes, reorder levels and supplier details. A later pack-size change applies only to future receipts.

Available stock equals saleable units on hand less active holds. A transfer leaves the sending store on dispatch and enters the receiving store on receipt. List any shortage against the dispatch for manager review. Keep damaged returns separate until a manager releases or writes them off. If two clerks try to reserve the last unit, only one hold can succeed.

Deliver a browser application with staff sign-in, printable transfer slips, a per-store reorder report and a dated movement ledger export. Every count correction must identify the person, reason and quantity difference.
