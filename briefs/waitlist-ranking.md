# Waitlist ranking

We need a Python function to rank applications when a class is oversubscribed. Each application includes an ID, an integer priority score, and a timezone-aware signup timestamp. Return a new list with the highest scores first. For equal scores, put the earliest signup first, comparing the actual instants even if the timestamps use different offsets.

When both score and signup instant match, preserve the applications' original order. Treat every entry as a separate application, including entries sharing an ID. Return an empty list for empty input and leave the original list in its original order.

For example, if Z and A both scored 8 and signed up at the same instant, B scored 8 and signed up one minute earlier, and C scored 9, the input order Z, A, B, C should produce C, B, Z, A.
