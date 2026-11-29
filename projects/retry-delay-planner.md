# Retry delay planner

Our background jobs need a Python function that returns the wait before each retry. The inputs are the initial delay in milliseconds, the maximum wait in milliseconds, and the number of retries. All three are integers. Return the list of delays so the caller can schedule the retries.

The first retry waits the initial delay, subject to the cap. Double the nominal delay on each later retry and apply the same cap. Once the cap is reached, every remaining retry waits that amount. The list counts retries after the first attempt. Reject a negative retry count or a delay or cap below one millisecond.

With a 100 ms initial delay, a 250 ms cap, and four retries, return 100, 200, 250, and 250. An initial delay of 300 ms with the same cap and two retries yields 250 and 250. Zero retries yields an empty list.
