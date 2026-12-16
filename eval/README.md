# Duck Studio benchmarks

How much sooner does a correct, approved solution arrive when the same team can work in parallel on one GPU?

| Case | Starting point | Fixed plan | Deliberate defect |
| --- | --- | --- | --- |
| [Warehouse](warehouse/brief.md) | Empty | Four independent summaries, then CLI | Wrong exit code on malformed JSON |
| [Reconciliation](reconciliation/brief.md) | Empty | Two CSV readers and a report writer, then CLI | A zero balance is treated as absent |
| [Inventory](inventory/brief.md) | Existing library with regression tests | Validation and storage, then order logic and integration | Equivalent retries depend on item order |

The warehouse task derives from the December 11 pilot. The plans, testing roles and private probes have changed since that pilot. Keep its timings separate from new results.

## Who writes and runs the tests?

All three benchmarks use a fixed `--reviewer-suite` with both fixed and live plans. For other live Python projects, `--reviewer-tests` alone lets the final reviewer generate a suite from the brief.

- **Implementation.** Nanbeige workers edit assigned production files with no shell. If a worker tries to write a verification file after editing all assigned files, Pi redirects it to hand off. A repeat without another successful edit sends the current code to review. This never grants approval.
- **Peer review.** Other Nanbeige agents inspect task diffs and can discuss issues with the author. Their comments are advisory.
- **Final review.** The harness runs the case’s fixed `acceptance.py` and any seed regressions against each integrated commit in a sandbox. It saves the suite outside the candidate as `workflow/reviewer_tests.py`. Inkling inspects implementation excerpts, peer comments and test results. It assigns supported defects to workers. An empty, incomplete or failing suite cannot lead to approval.
- **Independent grading.** After the workflow exits, the Python grader rechecks acceptance and runs `heldout.py` on the first reviewer-test pass and the final candidate when available. Only the grader runs the held-out checks. Agents receive neither their source nor their results. Developers with repository access can inspect both. A delivery requires reviewer approval and both independent checks to pass within the workflow budget.

## Verify the grader without a GPU

Run from the repository root on Linux with Git, Python 3.12+ and Bubblewrap with user namespaces enabled. Each check gets an isolated read-only Git snapshot, its own test script, system tools, private temporary storage and no network. The grader runs outside the timed workflow.

```sh
python3 -m unittest discover -s tests -p test_benchmarks.py
python3 -m eval.grade warehouse --controls
python3 -m eval.grade warehouse runs/baseline-2026-12-11-163542/warehouse/repo 6764e42589a816ade435225ddda96b8f9ee4ee1b
```

The December 15 warehouse pilot used five held-out checks. The current suite also passes a directory as the input path to exercise unreadable-file handling. The bundled dashboard preserves the original verdicts.

The December 11 snapshot now fails the additional invalid UTF-8 check. The current reference includes that repair. Controls require the reference to pass both suites, the empty candidate and any supplied seed to fail both, and the patched reference to fail only the held-out suite. To regrade any saved run, supply its case, workflow/repo directory and exact commit from result.json. The repo's HEAD can point at the seed.

## Measure parallel speedup

Follow the [managed server and Pi setup](../docs/live.md) first. Use a new output directory per run. Add `--dry-run` to print the underlying command without launching servers.

```sh
python3 -m eval.run warehouse --workers 1 --out runs/warehouse-1
python3 -m eval.run warehouse --workers 2 --out runs/warehouse-2
python3 -m eval.run warehouse --workers 4 --out runs/warehouse-4
python3 -m eval.compare runs/warehouse-1 runs/warehouse-2 runs/warehouse-4
```

Run one experiment at a time. Each gets 45 minutes for startup, any planning, work, retries, model swaps and review, with up to six rounds. Cleanup can extend wall time past the cap. External grading follows the timed workflow. A timeout preserves the last integration that reached reviewer testing, if any. Incomplete runs show partial token counts from available Python and Pi logs.

The serial baseline queues the same colleagues and tasks one at a time. It still includes peer review, office communication and escalation. The cap applies to coding and peer review. Four Nanbeige slots stay allocated with 65,536 tokens each and q4_0 KV cache. Peak active coding tasks come from task events and can be lower than the cap. Add `--planned` to every run in a separate block to include live Inkling planning. In that mode the task graph may vary with concurrency.

Speedup is serial wall time divided by parallel wall time. Parallel efficiency is that speedup divided by the configured worker cap. Saved seconds are serial minus parallel. All three require an approved, independently passing pair within budget. Keep failures in the success counts. The first reviewer-test pass can precede approval and does not establish held-out correctness. Event timestamps use the backend clock, while elapsed time includes process startup and shutdown.

Reviewer test inputs stay fixed across worker counts. Model outputs and review decisions can still vary. A single block is a pilot. Repeat with rotated orders (1/2/4, 2/4/1, 4/1/2) under comparable GPU load. Report each outcome, paired speedups and successful runs over all attempts. The manifest records source fingerprints and runtime metadata including model file sizes and modification times, not weight hashes. Archive local changes and model versions alongside results for publication.

## Telemetry

The runner writes `telemetry.json` before independent grading. It contains per-request metrics and the summary copied into `result.json` and shown by `eval.compare`. The output is available after a workflow failure or timeout. Values can be `null` when the required observations are missing. Percentiles use linear interpolation and include the sample count.

| Metric | Measurement |
| --- | --- |
| Decode and prefill TPS | llama.cpp's reported rates per server request, grouped by role. Client rows also include rates reported in the API response. Server request IDs are local to a server boot, and the two sources have no reliable common request ID. |
| Output per workflow second | Sum of reported server decode tokens divided by workflow wall time, including setup, tools, review and cleanup. The denominator excludes independent grading. For a saved run it defaults to the report's elapsed time unless supplied explicitly. |
| Output per request-active second | Sum of observed client completion tokens divided by the union of the same requests' wall-time intervals. Overlapping requests contribute one second per elapsed second. Intervals include queuing, prefill and transport. Requests without both usage and timestamps are excluded, and coverage counts accompany the rate. |
| Latency and TTFT | Python latency covers the HTTP attempt through body read, including separate attempts for the JSON-schema fallback. Pi latency covers payload submission through the assistant message. Pi TTFT ends on the first streamed text, reasoning or tool-call payload. Python uses non-streaming requests, and older Pi logs lack a first-token timestamp. |
| Cache and context | Hit fraction is cached prompt tokens divided by prompt tokens for requests with cache counts. The uncached count is the remaining prompt tokens. Pi includes cache reads and writes in its prompt token count. Legacy Pi cache counters can default to zero when the provider omits the field. Context fractions divide prompt tokens or prompt plus output by the configured context window. These describe token use, distinct from physical KV occupancy. |
| GPU | `gpu-samples.csv` records utilization, used and total VRAM, and power by device UUID at a target cadence of one second during the workflow. Average utilization and power use time-weighted samples. Idle time estimates the share of covered time at 0% utilization. Energy in Wh integrates adjacent power samples with the trapezoidal rule. Gaps longer than 2.5 sample periods and intervals missing either endpoint are excluded. Compare reports sampled device energy per completed project for approved, independently passing runs. Device energy includes other GPU activity during the sampled interval. |
| Model switching | Time from stopping one server role to the other role's health check succeeding, including shutdown and startup. When only the console log survives, completed switches are still counted and durations are unavailable. |
| Token attribution | Observed input and output tokens by phase, agent and task. Rework counts coding requests after a failed local task check or within a repeated scheduler attempt, when worker logs can be matched to task starts. Unmatched coding usage is reported separately. Total observed workflow tokens divided by unique tasks with a completion event gives tokens per completed task. Legacy logs can omit compaction usage, and an interrupted request can end before usage is reported. The top-level `tokens` use the workflow report when available. |
| Dependency wait | For first attempts with known prerequisites, time from plan creation to the latest prerequisite completion. Time from prerequisites completing to task start is shown separately. Tasks without the needed events are excluded and coverage is reported. Summed task wait can overlap across tasks. |

Rebuild telemetry from the saved warehouse pilot without starting a workflow. Its legacy GPU samples contain utilization and VRAM at roughly two-second intervals. Power, energy and TTFT are unavailable in this archive.

```sh
python3 -m eval.telemetry runs/baseline-2026-12-11-163542/warehouse \
  --gpu-csv runs/baseline-2026-12-11-163542/warehouse-gpu.csv --gpu-period-s 2
python3 -m unittest discover -s tests -p test_telemetry.py
```

## Recovery and comparison after a failure

The fixed plans declare the files each task owns. Pi rejects edits outside that list. Checkpoints for those tasks retain assigned changes. An unrecoverable task failure stops active sibling workers, leaving completed sibling commits intact.

The final reviewer sees changed paths and implementation excerpts ahead of test excerpts. Unsupported peer flags stay in the event log. If the reviewer cannot supply a verdict, it gets one shorter retry. The benchmark sets a 180-second planner request timeout. A second error yields a saved candidate and a failed workflow with status `review_failed`. It never grants approval. The runner retains the first commit that passes reviewer tests in `refs/bench/first-visible-pass` and independently grades it after the workflow as `first_visible_grade`. Use the separate final grade for delivery comparisons.

A full fixed-plan block is nine sequential workflows. Run `python3 -m eval.batch runs/NEW-BLOCK` from the repository root. Resume only an unchanged configuration. After scheduler, prompt or plan changes, start a new block to avoid combining different experiments.

## Track runs in MLflow

From the repository root, activate the Python environment used for benchmarks and install the optional dependencies.

```sh
uv pip install -r pyproject.toml --extra tracking
python -m eval.tracking runs/warehouse-fixed-20261215-114806
python -m eval.run warehouse --workers 1 --out runs/NEW-TRACKED-RUN --track
BENCHMARK_MLFLOW=1 python -m eval.batch runs/NEW-TRACKED-BLOCK
mlflow server --host 127.0.0.1 --port 5000 --backend-store-uri "sqlite:///$PWD/runs/.mlflow/tracking.db"
```

Open [the local MLflow UI](http://127.0.0.1:5000) and select the `duck-studio-benchmarks` experiment. Set `MLFLOW_TRACKING_URI` or `MLFLOW_EXPERIMENT_NAME` to choose another store or experiment. Historical imports also accept `--tracking-uri` and `--experiment`.

The import command accepts multiple run directories, block directories, or individual `result.json` and `manifest.json` files. It imports benchmark records for the current three-case suite, including failures and manifest-only attempts. A repeat import into the same experiment updates an existing run, including when a result becomes available for a manifest-only attempt. Older archives use the resolved directory to identify the run. New runs carry their identifier when moved. Standalone replay, smoke and December 11 pilot artifacts use other formats.

MLflow receives benchmark configuration, outcome, grade flags, and available numeric summary metrics including token use, inference rates and energy. Local JSON, request logs, commands, candidate files and evaluator output stay on disk. A tracking error leaves the benchmark result and exit code intact. Use the import command to recover the tracking entry.
