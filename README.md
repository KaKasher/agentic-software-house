# Software House Simulator

A little software house on one machine. Give it a job, let a few engineers work on different pieces, then put the pieces together and see if they work.

Right now the engineers are scripted. The demo gives them a tiny checkout app to finish, and the orchestrator does the real work of scheduling tasks, creating Git worktrees, merging commits, running tests, and deciding who needs another round. You don’t need a GPU or a model server to try it.

## Try it

You need Python 3.11+ and Git.

```sh
python3 -m house
python3 -m house --rework
python3 -m house --rework --rounds 1
```

The first command builds the checkout. The second starts with a deliberate pricing bug so you can watch the test fail and the right tasks rerun. The third hits the round limit and exits with code 2. Use `--workers 1` to watch the same plan run serially, or `--out <new-directory>` to pick the output location.

Each run prints where it saved the merged code and `report.json`. By default those are under `runs/`. A run succeeds automatically once its tests and review pass.

For a step-by-step explanation with runnable examples and source excerpts, open the [HTML walkthrough](docs/walkthrough.html).

## Where things live

- `house/` contains the orchestrator, Git worktree handling, CLI, and scripted adapters.
- `examples/checkout/` contains the seed project and acceptance tests.
- `tests/` checks the orchestration and Git behavior.
- `docs/` contains the [architecture plan](docs/architecture.md) and [model experiments](docs/model-experiments.md).
- `models/` and `.tools/` contain local weights, benchmark outputs, and runtimes when present.

```sh
python3 -m unittest discover -v
```
