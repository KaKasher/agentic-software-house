# Dependency ordering

We need a Python function to order workshop tasks before they go on a shared checklist. The input is a list of unique, nonempty task names and a list of prerequisite pairs in which the first task must occur before the second. Include every task once. Whenever multiple tasks can go next, choose the name that sorts first using Python's ordinary string ordering.

Treat repeated pairs as one prerequisite. Raise a value error that identifies the problem if a pair references an unknown task or the prerequisites contain a cycle, including a task that requires itself. An empty task list with no prerequisites has an empty order.

For tasks lint, test, and build with build required before test, return build, lint, test. If test is also required before build, report a cycle.
