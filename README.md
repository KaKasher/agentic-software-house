# Agentic Software House

I built a small software house and replaced the people with local AI agents. Each has a job, a personality and a desk. They write code, ask each other for help and argue about whether a fix is good enough to ship.

The office is called Duck Studio. Everyone’s a duck.

**[Play the interactive demo](https://kakasher.github.io/agentic-software-house/)** · [Watch the one-minute video](https://kakasher.github.io/agentic-software-house/duck-studio.mp4) · [Slides (EN/PL)](https://kakasher.github.io/agentic-software-house/presentation/) · [Architecture](docs/architecture.md)

[![The Duck Studio team at work. Open the interactive replay.](docs/media/duck-studio.gif)](https://kakasher.github.io/agentic-software-house/)

Choose **Take the tour** to follow a bug from the first review to the commit that fixed it. You can also click any duck to see its assignments and tool calls.

## How the team works

Ewa splits a brief into tasks and decides which ones can run in parallel. The [Python orchestrator](house/orchestrator.py) gives each worker a Git worktree. Workers use [Pi](harness/pi/worker.mjs) to read and edit files, then hand their commits to a teammate for review.

The [agent profiles](config/agents.json) shape how those conversations go. Żaneta checks edge cases across modules. Marek pushes back when a review is vague. Tomek has the final say. He reads the merged code, the peer discussion and the test results, then approves the build or sends specific tasks back.

Duck Studio [replays the event log](web/src/sim/runDirector.ts). The messages, review findings and Python files in the demo came from the recorded run. Tool timestamps are approximate.

## Where the six minutes went

The team built a [warehouse reporting CLI](eval/warehouse/brief.md) on one RTX 3090. **All four workers handed in their modules by 1:37. The finished build took 6:19.**

For the next 53 seconds, Michał wired the modules together while the other workers waited. Review, testing and two repairs took the rest of the run.

| Worker limit | Elapsed | Output tokens/s | Task retries | Independent grade |
| ---: | ---: | ---: | ---: | :--- |
| 1 | 6m 47s | 86.0 | 1 | Pass |
| 2 | 7m 59s | 87.3 | 2 | Pass |
| 4 | 6m 19s | 104.5 | 2 | Pass |

Going from one worker to four raised throughput by 22% and saved 27 seconds end to end. The two-worker run took the longest despite generating tokens slightly faster than the serial team.

*One run per setting. Same five tasks, four reserved inference slots, Nanbeige4.2-3B workers and Inkling 2 Mini for final review. The serial run kept peer review enabled.*

[Dashboard](docs/media/experiments.png) · [Measurements](web/public/experiments.json) · [Benchmark method](eval/README.md)

Two failure modes shaped the current harness. When worker shells were disabled for benchmarks, 3B workers kept trying to write scratch scripts (`_verify.py`, `_sanity_check.py`) outside their assigned files, hitting 29 blocked edits in a timed-out two-worker [CSV reconciliation](eval/reconciliation/brief.md) run. That led to the redirect-to-review guard in [loop-guard.mjs](harness/pi/lib/loop-guard.mjs). Earlier truncated diffs also hid the CLI source from final review and caused false rejections, so [workspace.py](house/workspace.py) now sends a changed-file inventory and implementation-first excerpts.

## Try it locally

With Python 3.12+ and Git, run a scripted checkout project that starts with a pricing bug. The command prints the paths to the repaired checkout and the run report.

```sh
python3 -m house --rework
```

To explore the studio and the recorded warehouse run without model weights, install Node.js 22.19+ and run the following from the repository root.

```sh
npm ci --prefix web
npm run build --prefix web
python3 -m house.web
```

Open [Duck Studio](http://127.0.0.1:8765/), the [replay](http://127.0.0.1:8765/demo) or [Experiments](http://127.0.0.1:8765/experiments). Keep the server on localhost because it can launch processes and read run logs.

For live projects, see the [local model guide](docs/live.md), [example briefs](briefs/) and [model experiments](docs/model-experiments.md).

<details>
<summary>Compare your own runs</summary>

Follow the [benchmark guide](eval/README.md) to create a matched set. You can [track results in MLflow](eval/README.md#track-runs-in-mlflow) or export the measurements for Duck Studio.

```sh
python3 -m eval.compare runs/warehouse-1 runs/warehouse-2 runs/warehouse-4 \
  --dashboard runs/comparison.json
```

Choose **Load JSON export** in Experiments. The exporter checks the benchmark, source fingerprint, planning mode, time budget and runtime settings before comparing runs.

</details>

<details>
<summary>Run the tests</summary>

The CPU suite uses Linux, Python 3.12+, Git and Bubblewrap with user namespaces enabled. The optional Pi integration tests use a local fake model server.

```sh
python3 -m unittest discover -v
npm ci --prefix harness/pi
HOUSE_TEST_PI_HTTP=1 python3 -m unittest tests.test_pi_worker_http -v
```

</details>

## What I’m still working on

- [ ] **Reviewer context experiments.** Replay saved defective and repaired commits with a truncated diff, implementation-first excerpts, acceptance test results and on-demand file reads. Measure defect recall, false rejections and token cost, including whether a reviewer catches a fix promised in chat that was never committed.
- [ ] **KV-cache and serving optimization.** Profile prefill/decode rates, KV-cache quantization (`f16`, `q8_0`, `q4_0`), per-slot context sizing, prompt prefix reuse and Inkling speculative decoding (`dspark`), then verify the best settings end to end on the graded warehouse benchmark.
- [ ] **Single-agent vs. team and persona ablations.** Compare one Nanbeige worker given the full brief against fixed-plan and Inkling-planned teams, and measure what personas and office chat actually add or cost across rotated runs on parallel and sequential tasks.
- [ ] **Mid-run crash recovery and resume.** Verify interrupting a live run and resuming from saved checkpoints without repeating completed tasks or losing sibling commits.
- [ ] **Duck Studio as a standalone app.** Separate the frontend from the simulator so sessions from Codex, Claude Code, T3 Code or Antigravity can stream into Duck Studio as ducks.
