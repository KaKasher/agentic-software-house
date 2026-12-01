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

The checkout demo still supports the fixed task plan under `--backend scripted` and `--backend pi`. With `--backend live`, the full LLM pipeline runs on arbitrary briefs (starting from `--seed` or an empty greenfield repo) using the colleague roster in `config/agents.json` (or `--roster`): Ewa Borsuk (Inkling 2 Mini) decomposes the brief into a validated task DAG with worker owners, Pi workers execute tasks in isolated worktrees with personas, session resumption, loop steering/handoff, and optional `send_message`/`read_messages` teammate chat (`house/office.py`), coworkers peer-review each round's task diffs, optional `--check` commands test the merged candidate with failure attribution, and Tomek Wróbel (Inkling) performs final review (with Ewa resolving merge conflicts lazily when needed). Runs write structured `events.jsonl` journals and token/timing breakdowns in `report.json`, and `python3 -m house.compare` runs paired with/without-personas evaluations. See the [run instructions](../README.md#run-arbitrary-projects-with-the-full-live-pipeline).

A failed check or review names the task that should fix it. The orchestrator rebuilds the affected worktrees from the seed and current dependency commits. Independent commits are reused. Each round rebuilds the integration candidate, so an old revision won't be merged alongside its replacement. The demo creates a new output directory and leaves the original example untouched.

Git handles merges. For a textual conflict, the workspace can call an optional resolver with the conflicting worktree and paths. If it can't resolve the conflict, Git aborts the merge and the orchestrator sends a bounded conflict diff to the owner of the incoming task. The round limit stops persistent failures. A clean merge can still fail an acceptance test, so every merged candidate is tested before review. The demo leaves the optional resolver disconnected.

Scripted runs simulate a 256K budget across up to four equal-size slots. Live sessions use the worker limit and per-slot context size configured in the CLI. Provision that capacity on the model server before running the CLI. The run report records the outcome, and each live attempt has a transcript with model and tool events.

## Model integration roadmap

| Phase | Model or tool | Job |
|---|---|---|
| Plan | Inkling 2 Mini | Turn an arbitrary brief and repo context into tasks with explicit dependencies and interfaces. |
| Schedule | Python | Validate the plan, choose ready batches, own worktrees, route rework, and record outcomes. |
| Implement | Nanbeige4.2-3B and Pi | Run independent coding sessions against one loaded worker checkpoint. The checkout demo uses this path today. |
| Integrate | Git and test runner | Assemble commits and run the acceptance checks. Use a separate Inkling session for cross-task conflicts if a model is needed. |
| Review | Small-model peers and Inkling 2 Mini | Let peers review each other's contributions and have Inkling check the merged diff and test evidence. Approval applies to the tested commit. |

Basal used to pick specialist roles for the text-only prototype. Inkling can do the task split and assignment together, so the new runtime has no Basal dependency. MiniCPM5-2B was the old text worker default.

On the 3090, `--manage-servers` automates the **Inkling planning → Nanbeige work and peer review → Inkling final review** handoff via `house/servers.py`: keeping the worker slot layout warm across rework rounds and stopping one `llama-server` cleanly before loading the next. See the [model notes](model-experiments.md).

## Office simulation roadmap

1. **Give the team a roster.** The [baseline profiles](../config/agents.json) define four workers, a team lead, and a final reviewer. Use their stable IDs when assigning work, creating sessions, and recording events. Let the user edit names, personalities, and model choices.
2. **Let colleagues talk during work.** Give them ways to ask about interfaces, request help or a second opinion, offer a quick look at another task, or just chat. When a colleague is waiting on a dependency, they could review available work or start an informal conversation. Record these actions so a run can show how the team actually spent its time.
3. **Add peer review.** Have colleagues review diffs from tasks they depend on or work alongside. Small-model peers review a specific diff and leave attributable comments. The larger Inkling reviewer also evaluates the candidate with the test evidence and makes the final review decision. Route actionable findings back to the relevant task.
4. **Make runs observable and comparable.** Extend the run logs with agents, assignments, chat, tool calls, reviews, timing, token use, and commit IDs. Use the same briefs, hardware, model settings, and acceptance checks for paired runs with and without personalities. Compare acceptance rate, elapsed time, token use, rework, and how often peer feedback changed the result.
5. **Build a web app that shows the office at work.** Show who's active, waiting, chatting, helping, or reviewing. Use the recorded events to replay a run and connect office activity to tasks, commits, tests, and review decisions.

## Company memory design

A company has a durable ID that spans projects and runs. A booking app and a later helpdesk project can both belong to `house-01`, so the colleagues carry their history from one project to the next. Another company can use the same roster with a fresh history.

Start with an append-only JSON Lines journal for each company, written by the Python orchestrator. Record both office events and resulting memory updates so current memory can be rebuilt and replayed. SQLite is an option when indexed lookups or transactional updates become useful.

1. **Record the audience and delivery.** Each event has an ordered ID, a project and task when applicable, an author, an audience, and any commit or test evidence. The audience can access the event. An observation records when a colleague actually receives or reads it. For example, a private message about a booking bug can be shared between Żaneta and Marek. A team announcement that the project passed acceptance can be shared with the full roster.
2. **Update each person's perspective.** Use newly observed events to update private recollections after a meaningful exchange or outcome. Key relationship notes by company, observer, and coworker, and cite the original event IDs. Count each observation once. Keep one-off incidents as recollections and look for independent evidence before inferring a pattern. Confidence in someone's technical judgment and comfort working with them can change independently.
3. **Give the agent relevant context.** At session start and rework, send a small memory section alongside the task. Prioritize current collaborators, open commitments, and recent exchanges relevant to the assignment. Give resolved incidents lower priority and retrieve them when the current task calls for that history. Use only the agent's own private notes and the events they've observed.
4. **Interrupt loops during work.** Track whether an attempt produces a new observation, changes the worktree, or completes a check. If the agent repeats an action without progress, redirect it to a concrete next action. If the loop persists, end the attempt with a handoff that records the blocker.
