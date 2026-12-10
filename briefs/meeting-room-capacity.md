# Meeting room capacity

We schedule meetings in a single office and need a Python function that tells us the minimum number of rooms required to host every meeting. The function receives start and end times as integer minutes from midnight and returns an integer.

A room becomes available at the exact minute its meeting ends. Meetings may arrive in any order, and identical meeting times represent separate bookings. Return zero for an empty schedule. Raise a value error for any interval outside the bounds of 0 through 1,440 minutes or whose end is at or before its start. Leave the caller's input unchanged.

For example, meetings from 540 to 600, 600 to 660, and 585 to 615 require two rooms. Two meetings from 540 to 600 require two rooms. A meeting ending at 600 and another starting at 600 require one room.
