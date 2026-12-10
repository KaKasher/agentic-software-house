# Inventory snapshots

Our warehouse staff need to see the stock count at any recorded revision. Build a Python function that accepts an opening quantity, an ordered list of signed integer stock changes, and a list of revision numbers to look up. Return the quantities in the order the revisions were requested, including repeated revisions.

Revision zero represents the opening quantity. Revision one includes the first change, and each later revision includes one additional change. Accept zero changes and negative stock totals so staff can see the exact quantities recorded. Reject a revision below zero or above the number of changes. The function may receive 100,000 changes and 100,000 lookups in a single call, so compute each prefix sum at most once.

For an opening quantity of 10 and changes of +3, −4, and 0, queries for revisions 2, 0, 3, 1, and 2 should return 9, 10, 9, 13, and 9.
