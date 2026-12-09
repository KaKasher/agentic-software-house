# Local model experiments

These are notes from separate benchmark experiments on the local RTX 3090 that informed the model defaults in the simulator. Both live Inkling 2 Mini planning/review and single-GPU `llama-server` handoff (`--manage-servers`) are now implemented in `--backend live`. See the [architecture](architecture.md) and [run instructions](../README.md#run-live-workers-with-pi).

## What we tried

- **Inkling 2 Mini UD-Q4_K_XL:** replaces Qwen in the plan. On the 3090 at 32K with an FP16 KV cache, the short-prompt median was about 49 tok/s and peak extra VRAM was 18.1 GiB. With the local DSpark draft model, that was about 83 tok/s and 19.5 GiB. It passed both small Pi edit fixtures and both structured review fixtures in the run with a 2,048-token output budget. These are standalone tests, not an end-to-end planner or reviewer benchmark. [Model card](https://thinkingmachines.ai/model-card/inkling-2-mini/) · Timings (`models/inkling/timings.jsonl`) · Pi results (`models/inkling/scores.json`) · Review fixtures (`models/inkling/review-2048.json`).
- **Nanbeige4.2-3B Q4_K_M:** the default live worker. In the eight-case Python coding fixture it passed 5/8. At 32K with FP16 cache, short-prompt generation was about 129 tokens/s in one run. Slot allocation tests with q4_0 cache measured roughly 9.25 GiB extra VRAM for 2 × 64K, 15.94 GiB for 4 × 64K, 15.95 GiB for 2 × 128K, and 22.63 GiB for 3 × 128K. The first three layouts were tested with short or partial contexts. Three near-full prompts took about 14 minutes. Retrieval returned no markers, and default batching ran out of memory. Coding scores (`models/lfm25/coding-scores.json`), slot timings (`models/nanbeige/long-context-timings.jsonl`), near-full run (`models/nanbeige/near-full-context-timings.jsonl`), retrieval control (`models/nanbeige/retrieval-control-timings.jsonl`).
- **LFM2.5-2.6B:** measured locally as a possible small worker, in Q4_K_M, QAD-Q4_0, and Q8_0. At 32K, Q4_K_M generated about 271 tokens/s after a short prompt and used about 2.46 GiB extra idle VRAM. It passed 4/8 coding cases, QAD-Q4_0 passed 2/8, and Q8_0 passed 4/8. Fast generation alone did not establish coding suitability. The fixture is small, uses one sample per case, and uses different sampling settings for Nanbeige and LFM. Timings (`models/lfm25/bench-timings.jsonl`), cases (`models/lfm25/coding-cases.json`), scores (`models/lfm25/coding-scores.json`), responses (`models/lfm25/coding-responses.jsonl`).
- **Qwen3.8-27B UD-Q4_K_M:** former planner and reviewer choice, kept here as a measured baseline. At 32K, one slot and FP16 cache, all layers fit on the GPU; measured incremental peak was about 17.01 GiB and generation was about 38 tokens/s after a short prompt. This is a throughput and memory test, not validation of planning or review quality. Comparison timings (`models/nanbeige/qwen-nanbeige-timings.jsonl`).
- **Qwen Pi adapter:** tested with Qwen before the switch to Inkling. Both base and adapter passed two scoped Pi file-edit fixtures; the adapter used two calls per task versus three for base. Adapter generation was about 32 tokens/s versus 38 for base on short prompts. Peak extra VRAM was 17.4 GiB with the adapter and 17.0 GiB without it. Two fixtures are too few to establish a general advantage. Scores (`models/qwen/pi-adapter/scores.json`), timings (`models/qwen/pi-adapter/timings.jsonl`), benchmark (`models/qwen/pi-adapter/benchmark.py`).
- **MiniCPM5-2B and Basal:** model files are available locally. Basal selected roles and MiniCPM drafted text in the old prototype. Neither is needed by the new CLI. The planned Inkling task planner takes over role assignment. These notes contain no measured performance or quality results for Basal or MiniCPM.
- **LFM3 and Spark:** researched only; no local benchmark result is claimed here.

The raw model files, logs, and benchmark data under `models/` and the runtime under `.tools/` are local to the test machine. The paths in these notes are relative to the repository root. Measurements include the conditions of this machine and its running desktop; compare the raw baselines and workloads before generalizing.

## Running servers locally

From the repository root, with the matching llama.cpp build and GGUF files already installed:

```sh
runtime="$PWD/.tools/llama-b12110"
bin="$runtime/llama-b12110"
export LD_LIBRARY_PATH="$bin:$runtime/cudart-llama-b12110-bin-ubuntu-cuda-12.8-x64"
```

Start one 32K slot for the default `python3 -m house --backend pi` run.

```sh
"$bin/llama-server" \
  -m "$PWD/models/nanbeige/Nanbeige4.2-3B-Q4_K_M.gguf" \
  --alias Nanbeige4.2-3B --host 127.0.0.1 --port 8080 \
  -ngl 99 -c 32768 -np 1 -no-kvu -fa on --fit off
```

Example worker phase, four 64K slots (total `-c` is shared across slots):

```sh
"$bin/llama-server" \
  -m "$PWD/models/nanbeige/Nanbeige4.2-3B-Q4_K_M.gguf" \
  --alias Nanbeige4.2-3B --host 127.0.0.1 --port 8080 \
  -ngl 99 -c 262144 -np 4 -no-kvu -fa on -ctk q4_0 -ctv q4_0 --fit off
```

For two 64K slots use `-c 131072 -np 2`; for two 128K slots use `-c 262144 -np 2`. Three 128K slots worked with `-c 393216 -np 3 -b 512 -ub 128`. This leaves about 0.5 GiB of VRAM at the measured peak. Check `/health` and the startup log's per-slot context before sending requests. Reserve space in each slot for output.

### Inkling planner and reviewer

From the repository root, stop Nanbeige and let CUDA memory release before starting Inkling on the same card:

```sh
bash models/inkling/serve.sh
```

The local launcher `models/inkling/serve.sh` uses the Inkling-capable llama.cpp build under `.tools/llama-unsloth-b12588/`. It serves `inkling-2-mini` at `http://127.0.0.1:8082`, with one 32K slot, an FP16 KV cache, and the downloaded DSpark draft model. Set `INKLING_DSPARK=0` before the command to try the base checkpoint alone. The launcher and weights are machine-local. (Under `--backend pi`, the checkout planner and reviewer remain scripted.)

### LFM2.5 comparison server

An optional LFM2.5 comparison server, matching the 32K timing setup:

```sh
"$bin/llama-server" \
  -m "$PWD/models/lfm25/LFM2.5-2.6B-Q4_K_M.gguf" \
  --host 127.0.0.1 --port 8080 -ngl 99 -c 32768 -np 1 \
  -fa on -ctk f16 -ctv f16 --fit off --reasoning-budget 768
```

The local benchmark script `models/lfm25/run-benchmark.py` contains the prompts, sampling settings and timing procedure. It starts servers and appends to existing raw results, so preserve or copy those files before rerunning it. These server examples reproduce standalone experiments; for integrated end-to-end server management, use `python3 -m house --backend live --manage-servers`.
