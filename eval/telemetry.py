"""Collect benchmark telemetry from workflow logs and optional NVIDIA samples."""
import argparse
from collections import defaultdict
from contextlib import contextmanager
import csv
import json
import math
from pathlib import Path
import re
import subprocess
from threading import Event, Thread
import time

from house.events import add_usage, zero_usage
from house.runtime import read_ndjson


def _number(value):
    return value if type(value) in (int, float) and math.isfinite(value) and value >= 0 else None


def _ratio(numerator, denominator):
    return numerator / denominator if numerator is not None and denominator else None


def _percentiles(values):
    values = sorted(value for value in values if value is not None)

    def at(fraction):
        position = (len(values) - 1) * fraction
        lower = math.floor(position)
        return values[lower] + (values[math.ceil(position)] - values[lower]) * (position - lower)

    return dict(n=len(values), p50=at(.5) if values else None, p95=at(.95) if values else None)


def read_report(path):
    try:
        report = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}
    return report if isinstance(report, dict) else {}


def _usage(raw):
    """Normalize provider or Pi usage. Pi input excludes cache reads and writes."""
    if not isinstance(raw, dict):
        return None, None
    if 'prompt_tokens' in raw:
        prompt, output = raw.get('prompt_tokens'), raw.get('completion_tokens')
        details = raw.get('prompt_tokens_details')
        cached = details.get('cached_tokens') if isinstance(details, dict) else None
        if cached is None:
            cached = raw.get('prompt_cache_hit_tokens', raw.get('cached_tokens'))
    else:
        parts = [_number(raw.get(key, 0)) for key in ('input', 'cacheRead', 'cacheWrite')]
        prompt = sum(parts) if 'input' in raw and None not in parts else None
        output, cached = raw.get('output'), raw.get('cacheRead')
    if not all(type(value) is int and value >= 0 for value in (prompt, output)):
        return None, None
    cached = cached if type(cached) is int and 0 <= cached <= prompt else None
    return dict(prompt_tokens=prompt, completion_tokens=output, total_tokens=prompt + output), cached


def _request(meta, data, usage, *, legacy_rate=None):
    timings = data.get('timings')
    if not isinstance(timings, dict):
        timings = {}
    tokens, cached = _usage(usage)
    prompt = tokens['prompt_tokens'] if tokens else None
    output = tokens['completion_tokens'] if tokens else None
    return dict(
        **meta, started_at=_number(data.get('started_at')), status=data.get('http_status'),
        latency_ms=_number(data.get('duration_ms')), ttft_ms=_number(data.get('ttft_ms')),
        decode_tps=_number(timings.get('predicted_per_second', legacy_rate)),
        prefill_tps=_number(timings.get('prompt_per_second')),
        prefill_tokens=_number(timings.get('prompt_n')),
        decode_tokens=_number(timings.get('predicted_n')),
        usage=tokens, cached_prompt_tokens=cached,
        uncached_prompt_tokens=prompt - cached if cached is not None else None,
        prompt_context_fraction=_ratio(prompt, meta.get('context_window')),
        total_context_fraction=_ratio(prompt + output, meta.get('context_window')) if tokens else None,
    )


def _worker_attempts(out, report):
    attempts = defaultdict(list)
    details = {Path(row['stdout']).stem: row for row in report.get('attempts', []) if row.get('stdout')}
    for path in (out / 'worker-logs').glob('worker-*.ndjson'):
        if not path.stem.removeprefix('worker-').isdigit():
            continue
        rows = read_ndjson(path)
        # Report paths can belong to another machine. The filename is local to this run.
        meta = {**details.get(path.stem, {}), **read_report(path.with_suffix('.meta.json'))}
        result = next((row for row in reversed(rows) if row.get('type') == 'result'), {})
        task = meta.get('task_id') or result.get('task_id')
        attempts[task].append((path.stem, meta, rows, result))
    return attempts


def _requests(out, report, events):
    contexts = {entry['model']: entry.get('context_window') for key in ('worker', 'planner')
                if (entry := report.get(key)) and entry.get('model')}
    for call in read_ndjson(out / 'llm-calls.ndjson'):
        meta = {key: call.get(key) for key in ('model', 'phase', 'agent_id', 'task_id', 'round', 'seq')}
        meta['context_window'] = call.get('context_window', contexts.get(meta['model']))
        meta['source'] = 'python'
        meta['rework'] = None
        for index, request in enumerate(call.get('requests') or [{}], 1):
            usage = request.get('usage') if 'requests' in call else call.get('usage')
            yield _request(dict(meta, attempt=index, error=call.get('error')), request, usage)

    starts = defaultdict(list)
    for event in events:
        if event.get('type') == 'task_started':
            starts[event.get('task_id')].append(event)
    for task, attempts in sorted(_worker_attempts(out, report).items(), key=lambda item: item[0] or ''):
        groups = []
        for attempt in sorted(attempts, key=lambda row: int(row[0].removeprefix('worker-'))):
            if not groups or not groups[-1][-1][3].get('setup_requested'):
                groups.append([])
            groups[-1].append(attempt)
        task_starts = starts[task]
        matched = task is not None and len(task_starts) == len(groups) and all(
            group[0][1].get('agent_id') == event.get('agent_id')
            for group, event in zip(groups, task_starts)
        )
        for index, group in enumerate(groups):
            event = task_starts[index] if matched else {}
            local_repair = False
            for attempt, info, rows, _result in group:
                for row in rows:
                    if row.get('type') == 'task_check' and row.get('success') is False:
                        local_repair = True
                    assistant = row.get('type') == 'message_end' and row.get('role') == 'assistant'
                    compaction = row.get('type') == 'compaction_end' and row.get('usage')
                    if not (assistant or compaction):
                        continue
                    model = row.get('model') or (report.get('worker') or {}).get('model')
                    request = row.get('request') or {'duration_ms': row.get('duration_ms')}
                    usage = request.get('usage') or row.get('usage')
                    # Pi initializes the counters at zero even if no provider usage arrives.
                    if assistant and usage is row.get('usage') and (
                            row.get('stop_reason') in ('error', 'aborted') or not (usage or {}).get('totalTokens')):
                        usage = None
                    meta = dict(
                        source='pi_compaction' if compaction else 'pi', phase='work', model=model,
                        agent_id=info.get('agent_id'), task_id=task, round=event.get('round'),
                        attempt=attempt, turn=row.get('turn'), error=row.get('error'),
                        rework=True if local_repair or (matched and index > 0) else (False if matched else None),
                        context_window=row.get('context_window', contexts.get(model)) if assistant else None,
                    )
                    yield _request(meta, request, usage, legacy_rate=row.get('generation_tokens_per_second'))


_SERVER_TIMING = re.compile(
    r'slot print_timing: id\s+(\d+) \| task\s+(\d+) \|\s*'
    r'(prompt eval|eval) time\s*=\s*([0-9.]+) ms\s*/\s*(\d+) tokens'
    r'\s*\([^,]+,\s*([0-9.]+) tokens per second\)'
)


def _server_requests(out):
    for path in sorted((out / 'server-logs').glob('*.server.log')):
        requests = {}
        boot = 0
        with path.open(errors='replace') as log:
            for line in log:
                if 'load_model: initializing, n_slots' in line:
                    boot += 1
                match = _SERVER_TIMING.search(line)
                if match is None:
                    continue
                slot, task, phase, ms, tokens, tps = match.groups()
                request = requests.setdefault((boot, int(slot), int(task)), dict(
                    server=path.name.removesuffix('.server.log'), boot=boot, slot=int(slot),
                    server_task_id=int(task),
                ))
                prefix = 'prefill' if phase == 'prompt eval' else 'decode'
                request.update({f'{prefix}_ms': float(ms), f'{prefix}_tokens': int(tokens),
                                f'{prefix}_tps': float(tps)})
        yield from requests.values()


def _union_seconds(intervals):
    total = 0
    right = -math.inf
    for start, end in sorted(intervals):
        total += max(0, end - max(start, right))
        right = max(right, end)
    return total


def _inference(requests, server_requests, elapsed):
    timed = [row for row in requests if row['source'] != 'pi_compaction']
    with_interval = [row for row in timed if row['started_at'] is not None and row['latency_ms'] is not None]
    measured = [row for row in with_interval if row['usage'] is not None]
    window = _union_seconds((row['started_at'], row['started_at'] + row['latency_ms'] / 1000)
                            for row in measured)
    interval_tokens = sum(row['usage']['completion_tokens'] for row in measured) if measured else None
    server_groups = defaultdict(list)
    for row in server_requests:
        server_groups[row['server']].append(row)
    server_output = [row['decode_tokens'] for row in server_requests if 'decode_tokens' in row]
    cache_pairs = [(row['cached_prompt_tokens'], row['usage']['prompt_tokens'])
                   for row in timed if row['cached_prompt_tokens'] is not None]
    cached, prompt = map(sum, zip(*cache_pairs)) if cache_pairs else (None, None)
    return dict(
        client_requests=len(timed), server_requests=len(server_requests),
        client_by_source={
            source: {metric: _percentiles(row[metric] for row in timed if row['source'] == source)
                     for metric in ('latency_ms', 'ttft_ms', 'decode_tps', 'prefill_tps',
                                    'prompt_context_fraction', 'total_context_fraction')}
            for source in sorted({row['source'] for row in timed})
        },
        server_by_role={
            role: {metric: _percentiles(row.get(metric) for row in rows)
                   for metric in ('decode_tps', 'prefill_tps')}
            for role, rows in sorted(server_groups.items())
        },
        aggregate_output_per_workflow_s=dict(
            tokens=sum(server_output) if server_output else None, seconds=elapsed,
            tps=_ratio(sum(server_output), elapsed) if server_output else None,
            server_requests_with_decode=len(server_output),
        ),
        aggregate_output_per_request_active_s=dict(
            tokens=interval_tokens, seconds=window if measured else None, tps=_ratio(interval_tokens, window),
            requests_with_interval=len(with_interval), requests_with_interval_and_usage=len(measured),
        ),
        cache=dict(requests=len(cache_pairs), cached_prompt_tokens=cached,
                   uncached_prompt_tokens=prompt - cached if prompt is not None else None,
                   prompt_tokens=prompt, hit_fraction=_ratio(cached, prompt)),
    )


def _task_metrics(requests, events):
    grouped = {key: defaultdict(zero_usage) for key in ('phase', 'agent_id', 'task_id')}
    tokens, rework, unclassified = zero_usage(), zero_usage(), zero_usage()
    observed = 0
    classified = 0
    for row in requests:
        if not (usage := row['usage']):
            continue
        observed += 1
        add_usage(tokens, usage)
        for key, buckets in grouped.items():
            add_usage(buckets[row[key] or '(unknown)'], usage)
        if row['rework'] is True:
            add_usage(rework, usage)
        elif row['rework'] is None and row['phase'] == 'work':
            add_usage(unclassified, usage)
        if row['rework'] is not None:
            classified += 1

    planned = next((event for event in events if event.get('type') == 'plan_created'), {})
    plan = {task['id']: task.get('depends_on', []) for task in planned.get('data', {}).get('tasks', [])}
    first_start, first_finish = {}, {}
    for event in events:
        task = event.get('task_id')
        if event.get('type') == 'task_completed' and task:
            first_finish.setdefault(task, event['seconds'])
        elif event.get('type') == 'task_started' and task:
            first_start.setdefault(task, event['seconds'])
    waits = {}
    ready_to_start = {}
    dependency_tasks = [task for task, deps in plan.items() if deps]
    for task in dependency_tasks:
        deps = plan[task]
        if task in first_start and all(dep in first_finish for dep in deps):
            ready_at = max(first_finish[dep] for dep in deps)
            if planned['seconds'] <= ready_at <= first_start[task]:
                waits[task] = ready_at - planned['seconds']
                ready_to_start[task] = first_start[task] - ready_at
    return dict(
        usage_rows=observed, tokens=tokens if observed else None,
        by_phase=dict(grouped['phase']), by_agent=dict(grouped['agent_id']),
        by_task=dict(grouped['task_id']), rework=rework if classified else None,
        classified_work_usage_rows=classified,
        unclassified_work=unclassified if grouped['phase'].get('work') else None,
        completed_tasks=len(first_finish),
        tokens_per_completed_task={key: _ratio(value, len(first_finish)) for key, value in tokens.items()}
        if observed and first_finish else None,
        dependency_wait=dict(planned_tasks_with_dependencies=len(dependency_tasks) if planned else None,
                             observed_tasks=len(waits), blocked_s_by_task=waits,
                             ready_to_start_s_by_task=ready_to_start,
                             total_blocked_task_s=sum(waits.values()) if waits else None),
    )


def _switches(report, console):
    entries = [(row['message'], row.get('seconds')) for row in report.get('events', [])]
    if not entries and console and console.is_file():
        entries = [(line.strip(), None) for line in console.read_text(errors='replace').splitlines()]
    switches = []
    stopping = starting = None
    for line, seconds in entries:
        if match := re.match(r'Stopping model server (\S+) ', line):
            stopping = (match[1], seconds)
            starting = None
        elif match := re.match(r'Starting model server (\S+) ', line):
            starting = (match[1], seconds)
        elif (match := re.match(r'Model server (\S+) ready ', line)) and starting and match[1] == starting[0]:
            if stopping and stopping[0] != starting[0]:
                duration = seconds - stopping[1] if seconds is not None and stopping[1] is not None else None
                switches.append(dict(from_role=stopping[0], to_role=starting[0], seconds=duration))
            stopping = starting = None
    durations = [row['seconds'] for row in switches if row['seconds'] is not None]
    return dict(completed_switches=len(switches) if entries else None, switches=switches,
                total_s=sum(durations) if durations else None, timing_s=_percentiles(durations))


_GPU_FIELDS = ('gpu_uuid', 'gpu_util_percent', 'memory_used_mib', 'memory_total_mib', 'power_w')
_GPU_PERIOD_S = 1.0
_GPU_QUERY = [
    'nvidia-smi', '--query-gpu=uuid,utilization.gpu,memory.used,memory.total,power.draw',
    '--format=csv,noheader,nounits',
]


@contextmanager
def sample_gpu(path):
    """Write flushed samples during the workflow. The GPU monitor is optional."""
    stopped = Event()

    def sample():
        with path.open('w', newline='') as stream:
            writer = csv.writer(stream)
            writer.writerow(('sampled_at_epoch', *_GPU_FIELDS))
            stream.flush()
            deadline = time.monotonic()
            while not stopped.is_set():
                try:
                    output = subprocess.run(_GPU_QUERY, capture_output=True, text=True, check=True, timeout=2).stdout
                except (OSError, subprocess.SubprocessError) as error:
                    path.with_suffix('.log').write_text(f'{error}\n')
                    return
                timestamp = time.time()
                if stopped.is_set():
                    return
                for row in csv.reader(output.splitlines(), skipinitialspace=True):
                    if len(row) == len(_GPU_FIELDS):
                        writer.writerow((timestamp, *row))
                stream.flush()
                deadline += _GPU_PERIOD_S
                now = time.monotonic()
                if deadline < now:
                    deadline = now + _GPU_PERIOD_S
                stopped.wait(deadline - now)

    thread = Thread(target=sample, name='benchmark-gpu-sampler')
    thread.start()
    try:
        yield
    finally:
        stopped.set()
        thread.join()


def _csv_number(value):
    try:
        return _number(float(value))
    except (TypeError, ValueError):
        return None


def _gpu_summary(path, period_s, elapsed):
    if path is None or not path.is_file():
        return dict(sample_period_s=None, devices={}, sampled_energy_wh=None)
    devices = defaultdict(dict)
    with path.open(newline='') as stream:
        for row in csv.DictReader(stream):
            timestamp = _csv_number(row.get('sampled_at_epoch'))
            if timestamp is not None:
                devices[row.get('gpu_uuid') or 'unknown'][timestamp] = {
                    field: _csv_number(row.get(field)) for field in _GPU_FIELDS[1:]
                }
    summaries = {}
    for gpu, samples in sorted(devices.items()):
        ordered = sorted(samples.items())
        observed = defaultdict(float)
        covered = defaultdict(float)
        for (start, left), (end, right) in zip(ordered, ordered[1:]):
            seconds = end - start
            if seconds > 2.5 * period_s:
                continue
            for key in ('gpu_util_percent', 'power_w'):
                a, b = left[key], right[key]
                if a is None or b is None:
                    continue
                covered[key] += seconds
                observed[key] += seconds * (a + b) / 2
                if key == 'gpu_util_percent':
                    observed['idle_s'] += seconds * ((a == 0) + (b == 0)) / 2
        peaks = {key: max((row[key] for row in samples.values() if row[key] is not None), default=None)
                 for key in _GPU_FIELDS[1:]}
        util_s = covered['gpu_util_percent']
        power_s = covered['power_w']
        summaries[gpu] = dict(
            samples=len(samples), utilization_covered_s=util_s, power_covered_s=power_s,
            utilization_coverage_fraction=_ratio(util_s, elapsed),
            power_coverage_fraction=_ratio(power_s, elapsed),
            average_util_percent=_ratio(observed['gpu_util_percent'], util_s),
            idle_s=observed['idle_s'] if util_s else None,
            idle_fraction=_ratio(observed['idle_s'], util_s),
            peak_memory_used_mib=peaks['memory_used_mib'], memory_total_mib=peaks['memory_total_mib'],
            peak_power_w=peaks['power_w'], average_power_w=_ratio(observed['power_w'], power_s),
            energy_wh=observed['power_w'] / 3600 if power_s else None,
        )
    energy = [row['energy_wh'] for row in summaries.values()]
    return dict(sample_period_s=period_s, devices=summaries,
                sampled_energy_wh=sum(energy) if energy and None not in energy else None)


def collect(out, *, elapsed_s=None, gpu_csv=None, gpu_period_s=_GPU_PERIOD_S, console=None):
    """Read available artifacts without modifying the workflow directory."""
    if not math.isfinite(gpu_period_s) or gpu_period_s <= 0:
        raise ValueError('GPU sample period must be positive')
    report = read_report(out / 'report.json')
    events = read_ndjson(out / 'events.jsonl')
    if elapsed_s is None:
        elapsed_s = _number(report.get('seconds'))
    requests = list(_requests(out, report, events))
    server_requests = list(_server_requests(out))
    return dict(
        schema_version=1,
        summary=dict(
            inference=_inference(requests, server_requests, elapsed_s),
            tasks=_task_metrics(requests, events),
            model_switches=_switches(report, console),
            gpu=_gpu_summary(gpu_csv, gpu_period_s, elapsed_s),
        ),
        client_requests=requests, server_requests=server_requests,
    )


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('workflow', type=Path)
    parser.add_argument('--elapsed-s', type=float)
    parser.add_argument('--gpu-csv', type=Path)
    parser.add_argument('--gpu-period-s', type=float, default=_GPU_PERIOD_S)
    parser.add_argument('--console', type=Path)
    args = parser.parse_args()
    print(json.dumps(collect(args.workflow, elapsed_s=args.elapsed_s, gpu_csv=args.gpu_csv,
                             gpu_period_s=args.gpu_period_s, console=args.console), indent=2))
