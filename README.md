# Software House Simulator

A little software house on one machine. The goal is to simulate a team of colleagues who have their own personalities, talk to each other, and review each other's work.

The CLI supports three backends: `scripted` (Python + Git checkout demo), `pi` (fixed checkout plan with live Pi/`llama.cpp` workers), and `live` (arbitrary project briefs with LLM planning, parallel Pi workers, small-model peer review, LLM final review, merge-conflict resolution, and optional single-GPU `llama-server` handoff).

## Run the scripted demo

You need Python 3.11+ and Git.

```sh
python3 -m house
python3 -m house --rework
python3 -m house --rework --rounds 1
```

The first command builds the checkout. The second starts with a deliberate pricing bug so you can watch the test fail and the right tasks rerun. The third hits the round limit and exits with code 2. Use `--workers 1` to watch the same plan run serially, or `--out <new-directory>` to pick the output location.

Each run prints where it saved the merged code and `report.json`. By default those are under `runs/`. A run succeeds automatically once its tests and review pass.

For a step-by-step explanation with runnable examples and source excerpts, open the [HTML walkthrough](docs/walkthrough.html).

## Run live workers with Pi

Install the Pi harness with Node.js 22.19 or later and npm.

```sh
npm ci --prefix harness/pi
```

Start a llama.cpp server with tool calling enabled. This example uses the Nanbeige checkpoint and a single 32K slot. See the [model notes](docs/model-experiments.md#running-servers-locally) for the locally bundled llama.cpp build.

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
python3 -m house --backend live --brief projects/csv-reconciliation.md \
  --planner-url http://127.0.0.1:8082 --pi-url http://127.0.0.1:8080

# Or let the CLI launch and swap local llama-server processes across phases on one GPU:
python3 -m house --backend live --brief projects/csv-reconciliation.md \
  --check "pytest -q" --manage-servers
```

Omit `--seed` to start from an empty greenfield repository, or pass `--seed <dir>` to work on an existing project. Live runs load the colleague roster from `config/agents.json` (`--roster <file>` to customize), inject personas (`--no-personas` to disable), give Pi workers persistent per-task worktrees plus a bounded `run_command` tool (`--no-worker-exec` to disable), enable teammate Q&A and 2-turn peer-review debate on Nanbeige (`--no-office-chat` / `--no-peer-debate` to disable), escalate stalled workers to Ewa (`--escalate-with-planner` to use Inkling), and record structured events to `events.jsonl` plus aggregated token usage in `report.json`. Pass `--memory` (or `--memory <path>`, default `runs/memory.jsonl`) to persist colleague recollections and coworker relationship history across projects (`--project <name>`, `--no-memory-reflection` for deterministic-only updates), and inspect it with `python3 -m house.memory`. Use `--no-peer-review`, `--no-resolve-conflicts`, `--no-resume`, or `--no-dspark` to toggle other pipeline features.

### Paired persona comparisons

Run paired with-personas vs. without-personas evaluations under identical settings:

```sh
python3 -m house.compare --brief projects/csv-reconciliation.md --manage-servers
```

This writes per-variant runs plus `comparison.json` comparing acceptance rate, elapsed time, token use, rework, office messages, and peer-review influence.

## Duck Studio Web UI

Launch the Duck Studio web server to watch live runs over SSE, scrub historical replays, inspect agent thinking/tool calls/LLM prompts, explore candidate files and persistent memory journals, launch or stop runs, and edit `config/agents.json`:

```sh
# 1. Build the static frontend bundle into web/dist/
npm install --prefix web
npm run build --prefix web

# 2. Start the zero-dependency Python web + SSE server
python3 -m house.web --host 127.0.0.1 --port 8765
```

For hot-reloading UI development alongside the backend, run `python3 -m house.web` in one terminal and `npm run dev --prefix web` in another (Vite proxies `/api/*` to `http://127.0.0.1:8765`). See [`web/README.md`](web/README.md) for details.

## Where things live

- `house/` contains the orchestrator, Git worktree handling, CLI, worker backends, memory journal, and the HTTP/SSE web backend (`house/web/`).
- `config/` contains the colleague roster (`config/agents.json`).
- `projects/` contains runnable project brief templates for `--backend live` and the Web Studio launcher.
- `harness/pi/` contains the Pi worker and its optional Node.js dependencies.
- `web/` contains the interactive isometric Duck Studio frontend (`web/src/`), runtime voxel JSONs (`web/assets/`), and voxel asset generators (`web/tools/voxels/`).
- `examples/checkout/` contains the seed project and acceptance tests.
- `tests/` checks the orchestration, Git behavior, live worker integration, memory journal, and web API/SSE endpoints.
- `docs/` contains the [architecture](docs/architecture.md) and [model experiments](docs/model-experiments.md).
- `models/` and `.tools/` contain local weights, benchmark outputs, and runtimes when present.

## Verify

```sh
python3 -m unittest discover -v
```

To exercise the installed Pi harness against a local test server, run the optional HTTP test after installing the Node dependencies.

```sh
HOUSE_TEST_PI_HTTP=1 python3 -m unittest tests.test_pi_worker_http -v
```
