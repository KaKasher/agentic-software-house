# Software house architecture

The simulator coordinates a team of engineers through a software project. The long-term simulation gives each colleague a consistent identity, a model, and ways to work together while the orchestrator keeps track of what gets delivered.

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

The checkout demo still supports the fixed task plan under `--backend scripted` and `--backend pi`. With `--backend live`, the full LLM pipeline runs on arbitrary briefs (starting from `--seed` or an empty greenfield repo) using the colleague roster in `config/agents.json` (or `--roster`): Ewa Borsuk (Inkling 2 Mini) decomposes the brief into a validated task DAG with worker owners, Pi workers execute tasks in isolated worktrees with personas, session resumption, loop steering/handoff, and optional `send_message`/`read_messages` teammate chat (`house/office.py`), coworkers peer-review each round's task diffs, optional `--check` commands test the merged candidate with failure attribution, and Tomek Wróbel (Inkling) performs final review (with Ewa resolving merge conflicts lazily when needed). Runs write structured `events.jsonl` journals and token/timing breakdowns in `report.json`, and `python3 -m house.compare` runs paired with/without-personas evaluations. See the [run instructions](live.md#run-arbitrary-projects-with-the-full-live-pipeline).

A failed check or review names the task that should fix it. The orchestrator rebuilds the affected worktrees from the seed and current dependency commits. Independent commits are reused. Each round rebuilds the integration candidate, so an old revision won't be merged alongside its replacement. The demo creates a new output directory and leaves the original example untouched.

Git handles merges. For a textual conflict, the workspace can call an optional resolver with the conflicting worktree and paths. If it can't resolve the conflict, Git aborts the merge and the orchestrator sends a bounded conflict diff to the owner of the incoming task. The round limit stops persistent failures. A clean merge can still fail an acceptance test, so every merged candidate is tested before review. The demo leaves the optional resolver disconnected.

Scripted runs simulate a 256K budget across up to four equal-size slots. Live sessions use the worker limit and per-slot context size configured in the CLI. Provision that capacity on the model server before running the CLI. The run report records the outcome, and each live attempt has a transcript with model and tool events.

## Model integration architecture

| Phase | Model or tool | Job |
|---|---|---|
| Plan | Inkling 2 Mini | Turn an arbitrary brief and repo context into tasks with explicit dependencies and interfaces. |
| Schedule | Python | Validate the plan, choose ready batches, own worktrees, route rework, and record outcomes. |
| Implement | Nanbeige4.2-3B and Pi | Run independent coding sessions against one loaded worker checkpoint. |
| Integrate | Git and test runner | Assemble commits and run the acceptance checks, using Inkling for cross-task conflicts when needed. |
| Review | Small-model peers and Inkling 2 Mini | Let peers review each other's contributions and have Inkling check the merged diff and test evidence. Approval applies to the tested commit. |

Basal used to pick specialist roles for the text-only prototype. Inkling handles task splitting and assignment together, so the runtime has no Basal dependency. MiniCPM5-2B was the old text worker default.

On the 3090, `--manage-servers` automates the **Inkling planning → Nanbeige work and peer review → Inkling final review** handoff via `house/servers.py`: keeping the worker slot layout warm across rework rounds and stopping one `llama-server` cleanly before loading the next. See the [model notes](model-experiments.md).

## Office simulation design

1. **Team roster (`config/agents.json`).** The [baseline profiles](../config/agents.json) define four workers, a team lead, and a final reviewer. The pipeline uses their stable IDs when assigning work, creating sessions, and recording events, and the Duck Studio UI lets the user edit names, specialties, and personas.
2. **In-run office chat (`house/office.py`).** Colleagues use `send_message` and `read_messages` to ask about interfaces, request help or a second opinion, and keep waiting teammates responsive via idle auto-replies while recording every message to `events.jsonl`.
3. **Peer & final review.** Colleagues peer-review diffs (with optional 2-turn peer debate), and the larger Inkling reviewer evaluates the candidate against acceptance test evidence and makes the final review decision, routing actionable findings back to the relevant task.
4. **Observable & comparable runs (`house/compare.py`).** Run logs record agents, assignments, chat, tool calls, reviews, timing, token use, and commit IDs. Paired evaluations run identical briefs, settings, and checks with and without personas to compare acceptance rate, elapsed time, token use, rework, and peer-review influence.
5. **Duck Studio Web UI (`web/` & `house/web/`).** Displays the team at work in an isometric pixel-art studio loft, streams live runs over SSE, replays historical runs, inspects thinking/tool/LLM traces, browses candidate files and memory journals, launches/stops runs, and edits `config/agents.json`.

## Persistent memory

Colleagues carry their history across projects and runs through a single append-only JSON Lines journal (`house/memory/`, enabled via `--memory [path]`, defaulting to `runs/memory.jsonl`). Deleting the file or passing a different path starts a fresh history. Both office events, explicit observations, and resulting memory updates are recorded so current memory can be rebuilt and replayed deterministically (`python3 -m house.memory [path] [--replay-until ID]`).

1. **Record the audience and delivery.** Each event has an ordered ID, a run and project label, an author, an audience, and any commit or test evidence. Only members of the audience can observe or cite the event. An observation records when a colleague actually receives or reads it.
2. **Update each person's perspective.** At run end, colleagues update private recollections from their newly observed events via LLM reflection (reusing whichever model server is already loaded, with deterministic fallback or `--no-memory-reflection`). Relationship notes are keyed by `(observer, coworker)` and cite original event IDs. Each observation is counted once. One-off incidents remain recollections until independent evidence supports a pattern. Technical confidence and working comfort change independently.
3. **Give the agent relevant context.** At planning, session start, rework, office chat, and review, `build_context()` sends a bounded private memory section prioritizing current collaborators, open commitments, recent observed exchanges, and keyword-matched resolved incidents — using only the agent's own private notes and events they personally observed.
4. **Interrupt loops during work.** Implemented in `harness/pi/lib/loop-guard.mjs` (wired into `harness/pi/worker.mjs`): tracks whether each turn edits the worktree or yields a new observation, steers repeated no-progress calls toward a concrete next action, and aborts with a blocker handoff if the loop persists.
