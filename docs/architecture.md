# Software house architecture

The job of the simulator is to coordinate a few engineers through one software project. Tasks come from the brief. A task might update an importer, write a migration, or change an API and its callers.

```text
Project description + starting code
  ↓
Planner → tasks, dependencies, interface contract, acceptance checks
  ↓
Python orchestrator → choose a batch of ready tasks and give each a Git worktree
  ↓
Workers → edit their own copies and return commits
  ↓
Git integration worktree → merge commits in dependency order
  ↓
Acceptance tests → reviewer
  ├─ pass + approval → finished commit + run report
  └─ findings → rerun affected tasks and their dependents, then merge again
```

## What works now

The checkout demo ships with a fixed task plan. Pricing and money formatting run together, then the receipt task starts from a worktree with both dependency commits. Each worker commits its changes in a disposable Git repo. The acceptance tests live outside the worker worktrees. Only after those tests pass does the scripted reviewer check the combined result.

A failed check or review names the task that should fix it. The orchestrator rebuilds the affected worktrees from the seed and current dependency commits. Independent commits are reused. Each round rebuilds the integration candidate, so an old revision won't be merged alongside its replacement. The demo creates a new output directory and leaves the original example untouched.

Git handles merges. For a textual conflict, the workspace can call an optional resolver with the conflicting worktree and paths. If it can't resolve the conflict, Git aborts the merge and the orchestrator sends a bounded conflict diff to the owner of the incoming task. The round limit stops persistent failures. A clean merge can still fail an acceptance test, so every merged candidate is tested before review. The demo leaves the optional resolver disconnected.

The scheduler budgets up to 256K tokens across at most four **equal-size slots**. A batch of two gets a proposed layout of 2 × 128K. A batch of four gets 4 × 64K. A task that needs a bigger slot may run in another batch. These are logged planning decisions. The scripted run never allocates GPU memory.

## Where the models go later

| Phase | Model or tool | Job |
|---|---|---|
| Plan | Inkling 2 Mini | Turn an arbitrary brief and repo context into tasks with explicit dependencies and interfaces. |
| Schedule | Python | Validate the plan, choose ready batches and slot sizes, own worktrees, route rework, and record outcomes. |
| Implement | Nanbeige4.2-3B | One loaded worker checkpoint with independent sessions. Pi can run the tool loop inside each session. |
| Integrate | Git and test runner | Assemble commits and run the acceptance checks. Use a separate Inkling session for cross-task conflicts if a model is needed. |
| Review | Inkling 2 Mini | Check the merged diff and test evidence in a fresh session. Success applies to the tested commit. |

Basal used to pick specialist roles for the text-only prototype. Inkling can do the task split and assignment together, so the new runtime has no Basal dependency. MiniCPM5-2B was the old text worker default.

On the 3090, the likely order is **Inkling planning → Nanbeige worker batches → Inkling integration or review**. Stop the worker server before loading Inkling. While jobs are active, keep the existing slot layout. A later batch can take a different layout after requests drain and state is saved. Model-server control, live planners and reviewers, Pi, and session resumption are future adapters. The [model notes](model-experiments.md) record what has already been tested separately.

For a standalone server, see the [Inkling run command](model-experiments.md#inkling-planner-and-reviewer).

The next useful integration test is a live Nanbeige worker on this same small fixture. Once that works, connect a live reviewer and measure time from brief to tested, approved commit.
