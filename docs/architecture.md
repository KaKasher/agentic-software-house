# Architecture

Agentic Software House is a Python orchestrator, a sandboxed Node.js worker harness and a local web UI that coordinate small local LLMs on one GPU. Each colleague has a profile, a Git worktree and an event log so runs can be debugged, replayed and graded offline.

```text
Project brief + optional seed repo
  ↓
Planner (Inkling 2 Mini) → validated task DAG, owners, acceptance criteria
  ↓
Python orchestrator → pick ready batch, create per-task Git worktrees
  ↓
Pi workers (Nanbeige4.2-3B) → edit files in isolated worktrees, chat, commit
  ↓
Peer review (Nanbeige4.2-3B) → inspect each task diff, optional 2-turn debate
  ↓
Git integration worktree → merge commits in dependency order (resolve conflicts if needed)
  ↓
Sandboxed tests → Final reviewer (Inkling 2 Mini)
  ├─ pass + approval → accepted commit + report
  └─ findings → rebuild affected worktrees and dependents, run next round
```

## Where the code lives

| Directory | Responsibility | Key files |
| --- | --- | --- |
| `house/` | Orchestrator, Git worktrees, LLM client, server handoff, memory journal and local web server | [orchestrator.py](../house/orchestrator.py), [workspace.py](../house/workspace.py), [llm.py](../house/llm.py), [servers.py](../house/servers.py), [live/](../house/live/), [memory/](../house/memory/), [web/](../house/web/) |
| `harness/pi/` | Node.js worker wrapper around Pi: worktree file tools, Bubblewrap shell tool, office chat tools and loop guard | [worker.mjs](../harness/pi/worker.mjs), [exec-tool.mjs](../harness/pi/lib/exec-tool.mjs), [loop-guard.mjs](../harness/pi/lib/loop-guard.mjs), [worktree-tools.mjs](../harness/pi/lib/worktree-tools.mjs) |
| `eval/` | Three-case benchmark suite, isolated visible/held-out grader, telemetry collector, MLflow tracking and static demo exporter | [grade.py](../eval/grade.py), [run.py](../eval/run.py), [compare.py](../eval/compare.py), [telemetry.py](../eval/telemetry.py), [tracking.py](../eval/tracking.py), [README.md](../eval/README.md) |
| `web/` | Duck Studio TypeScript/Vite frontend: isometric voxel studio, live SSE viewer, offline replay and Experiments dashboard | [main.ts](../web/src/main.ts), [runDirector.ts](../web/src/sim/runDirector.ts), [demo.ts](../web/src/demo.ts), [experiments.ts](../web/src/ui/experiments.ts) |

## How a run executes

| Phase | Owner | Job |
| --- | --- | --- |
| Plan | Inkling 2 Mini (`Ewa Borsuk`) | Turn a brief and starting repository snapshot into a topologically validated task DAG, worker assignments and acceptance criteria. Benchmarks can also replay a fixed `plan.json`. |
| Schedule | Python ([orchestrator.py](../house/orchestrator.py)) | Pick ready task batches respecting dependencies, worker limits and one-task-per-colleague rules. Route rework and stop at the round limit. |
| Implement | Nanbeige4.2-3B + Pi ([worker.mjs](../harness/pi/worker.mjs)) | Run coding sessions in parallel worktrees against one loaded worker server, with session resumption across rework rounds. |
| Peer review | Nanbeige4.2-3B ([review.py](../house/live/review.py)) | Review each round's task diffs against the task spec, with an optional 2-turn debate between reviewer and author. |
| Integrate | Git + optional Inkling resolver ([workspace.py](../house/workspace.py)) | Rebuild a fresh candidate worktree from the seed and merge commits in dependency order. On a conflict, call the lead resolver or send a bounded conflict diff back to the task owner. |
| Verify & approve | Sandboxed test runner + Inkling 2 Mini (`Tomek Wróbel`) | Run tests against the exact integrated commit, then evaluate changed files, implementation-first diff excerpts, peer comments and check results before approving or assigning rework. |

### Isolation, worktrees and sandboxing

Every run creates a fresh Git repository from the seed (or an empty directory) under its output folder, leaving the source untouched. Each task gets its own detached Git worktree containing only the seed plus its merged dependency commits. When a round triggers rework, only the flagged tasks and their dependents are rebuilt; unrelated commits are reused.

- **File boundaries.** Pi's file tools confine reads and writes to the task worktree. When tasks declare `owned_files` (as in the fixed benchmark plans), edits outside the assigned paths are blocked in the harness and rechecked via Git before commit.
- **Bubblewrap shell sandbox.** Worker `run_command` calls ([exec-tool.mjs](../harness/pi/lib/exec-tool.mjs)) run inside `bwrap` with `--unshare-net`, read-only system directories, a private `/tmp` and a masked `.git` entry so generated code cannot tamper with Git history or reach the network. If `bwrap` is unavailable, `run_command` fails closed unless `--no-worker-exec` or `HOUSE_ALLOW_UNSANDBOXED_EXEC=1` is set.
- **Shared Python dependencies.** When worker shells are enabled, [environment.py](../house/environment.py) probes the sandbox before planning and uses host `uv` (`--only-binary :all:`) to build a shared, read-only wheel directory per dependency set.
- **Reviewer-owned testing.** Under `--reviewer-tests`, workers edit production files only with no shell. [reviewer_tests.py](../house/live/reviewer_tests.py) executes the reviewer's test suite (either generated from the brief or pinned with `--reviewer-suite`) against a clean read-only `git archive` snapshot inside `bwrap --unshare-all` ([python_checks.py](../house/python_checks.py)) and fails closed if the suite is empty, skipped or exits before printing its completion marker.

### Reliability and failure recovery

Small local models fail in predictable ways, so the pipeline treats model errors as normal control flow rather than fatal crashes:

- **Structured-output fallback.** [llm.py](../house/llm.py) requests strict `response_format: json_schema` first. If a `llama.cpp` chat template rejects JSON-schema grammars with HTTP 400 (as Nanbeige does), it falls back to forced single-tool calling with the same schema.
- **Loop detection and steering.** [loop-guard.mjs](../harness/pi/lib/loop-guard.mjs) tracks repeated identical tool calls, consecutive failing turns, edit stalls and repeated attempts to create scratch verification files under `--reviewer-tests`. It first steers the model with a targeted nudge, then aborts with a structured handoff if the loop persists.
- **Checkpointing and escalation.** Unfinished work on a failed, timed-out or aborted attempt is saved to a worktree-local checkpoint ref (`git commit-tree`) without advancing `HEAD`, and restored if the task retries with unchanged dependencies. When a worker fails, Ewa can clarify the task or reassign it to another colleague. An unrecoverable failure stops active sibling workers while preserving already-completed sibling commits.
- **Bounded review evidence.** [workspace.py](../house/workspace.py) builds final-review context with a changed-file inventory followed by implementation-first diff excerpts (reserving a smaller slice for test diffs) so large test files cannot crowd out the production code. If the final reviewer fails to return a valid verdict, it gets one retry with shorter evidence; a second failure stops the run as `review_failed` without granting approval.

## Running two models on one GPU

Live runs use a larger model for planning, conflict resolution and final review (Inkling 2 Mini) and a smaller model served across parallel slots for coding, chat and peer review (Nanbeige4.2-3B).

With `--manage-servers`, [servers.py](../house/servers.py) swaps `llama-server` processes across phases on a single GPU:

```text
Inkling (plan) → stop → Nanbeige (work + peer review, kept warm across rework) → stop → Inkling (final review)
```

Each server runs in its own process group, waits on `/health` until ready and tears down cleanly before the next model claims VRAM. See [docs/model-experiments.md](model-experiments.md) for the RTX 3090 VRAM and throughput measurements, and [docs/live.md](live.md) for CLI flags.

## Team simulation and persistent memory

- **Roster ([config/agents.json](../config/agents.json)).** Defines four workers, a team lead and a final reviewer with stable IDs, specialties and persona prompts. Personas can be disabled with `--no-personas`, and [house/compare.py](../house/compare.py) runs paired with/without-persona evaluations on the same brief.
- **In-run office chat ([office.py](../house/office.py)).** A local loopback HTTP mailbox exposes `send_message` and `read_messages` to Pi workers so colleagues can ask interface questions during a run. Idle teammates auto-reply via the worker model while every exchange is logged to `events.jsonl`.
- **Cross-project memory ([house/memory/](../house/memory/)).** Enabled with `--memory`, an append-only JSONL journal records events with explicit audiences plus separate observation records when an agent actually reads them. At run end, each colleague reflects on newly observed events (LLM reflection with deterministic fallback) to update private recollections and per-coworker `(technical, comfort)` relationship notes citing source event IDs. Before each phase, `build_context()` assembles a bounded private memory block using only what that colleague personally observed, prioritizing current collaborators, open commitments, recent exchanges and keyword-matched history. The full state can be replayed to any event ID with `python3 -m house.memory`.

## Observability, benchmarks and Duck Studio

Every live run writes structured artifacts to its output directory:

- `events.jsonl`: ordered timeline of phases, task transitions, colleague statuses, office messages, reviews and usage.
- `llm-calls.ndjson`: direct Python LLM calls with prompts, reasoning, parsed outputs, HTTP timings and fallbacks.
- `worker-logs/worker-*.ndjson`: per-attempt Pi transcripts, streamed TTFT, tool calls and compaction events.
- `report.json`: final status, commit SHA, task graph, review history and token breakdown.

The local web server ([house/web/](../house/web/)) serves the Duck Studio UI ([web/](../web/)), streams active runs over SSE with resumable cursors, browses candidate files and memory journals, and restricts mutating requests to loopback `Host`/`Origin` headers with `application/json`.

The benchmark harness ([eval/](../eval/README.md)) wraps live runs with a 45-minute wall-clock cap, GPU power/VRAM sampling (`gpu-samples.csv`), post-run telemetry aggregation ([telemetry.py](../eval/telemetry.py)) and an independent offline grader ([grade.py](../eval/grade.py)) that checks both the visible acceptance suite and a private held-out suite that agents never see.

For fast local testing without model weights or a GPU, `--backend scripted` runs a deterministic checkout simulation and `--backend pi` pairs the scripted planner/reviewer with live or fake OpenAI-compatible Pi workers.
