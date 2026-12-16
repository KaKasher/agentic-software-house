# Running local models

Run these commands from the repository root. For managed inference, check the paths and environment variables in [servers.py](../house/servers.py) against your installation first. Live workers execute shell commands inside a Bubblewrap (`bwrap`) sandbox with no network access; if `bwrap` is unavailable, `run_command` fails closed unless you disable worker shells (`--no-worker-exec`) or explicitly opt in with `HOUSE_ALLOW_UNSANDBOXED_EXEC=1`. Always use an isolated environment without credentials.

## Run live workers with Pi

Install the Pi harness with Node.js 22.19 or later and npm.

```sh
npm ci --prefix harness/pi
```

Start a llama.cpp server with tool calling enabled. This example uses the Nanbeige checkpoint and a single 32K slot. See the [model notes](model-experiments.md#running-servers-locally) for the llama.cpp builds used here. Weights and server binaries are local to the benchmark machine and excluded from Git.

```sh
llama-server -m models/nanbeige/Nanbeige4.2-3B-Q4_K_M.gguf \
  --alias Nanbeige4.2-3B --host 127.0.0.1 --port 8080 \
  -ngl 99 -c 32768 -np 1 -no-kvu -fa on --fit off
```

From the repository root in another terminal, run the checkout with live workers.

```sh
python3 -m house --backend pi
```

Pi starts a fresh session for each task attempt. It can list, read, edit, and write files in the task's worktree. The orchestrator commits the edits, merges the commits, runs the external acceptance tests, and sends failures back to the relevant tasks. The run directory contains `report.json` and per-attempt logs with model replies, token usage, and file-tool calls under `worker-logs/`.

`--pi-url` and `--pi-model` select the server and the model alias. `--pi-context` is the context size **per server slot** in tokens. Set `--workers` to match the desired number of parallel sessions and provision at least that many slots on the server. For two 32K slots with a separate KV cache per slot, use `-c 65536 -np 2 -no-kvu` and run the CLI with `--workers 2`. Pi persists sessions per task across rework rounds (`--no-resume` disables this) and detects repeated no-progress loops. Use `python3 -m house --help` for output-token, turn-limit, and timeout options.

## Run arbitrary projects with the full live pipeline

With `--backend live`, the planner model decomposes any brief into a task DAG, Pi workers implement tasks in isolated worktrees, peers review each task diff, external acceptance checks run against the merged candidate, and the final reviewer evaluates the diff, test output, and peer comments (with optional automated conflict resolution).

```sh
# Against already-running planner (Inkling) and worker (Nanbeige) servers:
python3 -m house --backend live --brief briefs/csv-reconciliation.md \
  --planner-url http://127.0.0.1:8082 --pi-url http://127.0.0.1:8080

# Or let the CLI launch and swap local llama-server processes across phases on one GPU:
python3 -m house --backend live --brief briefs/csv-reconciliation.md \
  --check "pytest -q" --manage-servers
```

Omit `--seed` to start from an empty greenfield repository, or pass `--seed <dir>` to work on an existing project. Live runs load the colleague roster from `config/agents.json` (`--roster <file>` to customize), inject personas (`--no-personas` to disable), give Pi workers persistent per-task worktrees plus a bounded `run_command` tool (`--no-worker-exec` to disable), enable teammate Q&A and 2-turn peer-review debate on Nanbeige (`--no-office-chat` / `--no-peer-debate` to disable), escalate stalled workers to Ewa (`--escalate-with-planner` to use Inkling), and record structured events to `events.jsonl` plus aggregated token usage in `report.json`. Pass `--memory` (or `--memory <path>`, default `runs/memory.jsonl`) to persist colleague recollections and coworker relationship history across projects (`--project <name>`, `--no-memory-reflection` for deterministic-only updates), and inspect it with `python3 -m house.memory`. Use `--no-peer-review`, `--no-resolve-conflicts`, `--no-resume`, or `--no-dspark` to toggle other pipeline features.

### Worker environment and Python dependencies

Live runs probe executable commands and Python test modules inside the worker shell before planning. For Python dependencies, declare registry packages in `requirements.lock`, `requirements.txt`, or `[project].dependencies` in `pyproject.toml`, in that order. The simulator uses host `uv` to install wheels into a shared run-local environment. Workers and task checks reuse it for matching declarations. A worker that changes the declarations can call `setup_dependencies` to prepare them and resume in the same worktree. The resolved package versions are saved beside the installed wheels.

With `--manage-servers`, use `--pi-kv-cache q8_0` or `q4_0` to reduce the worker server's KV cache allocation. Use `--pi-no-thinking` with worker chat templates that support the `enable_thinking` setting. Both options leave the planner server configuration alone.

### Paired persona comparisons

Run paired with-personas vs. without-personas evaluations under identical settings:

```sh
python3 -m house.compare --brief briefs/csv-reconciliation.md --manage-servers
```

This writes per-variant runs plus `comparison.json` comparing acceptance rate, elapsed time, token use, rework, office messages, and peer-review influence.

