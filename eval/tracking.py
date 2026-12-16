"""Publish allowlisted benchmark summaries to an optional MLflow experiment."""
import argparse
from collections.abc import Mapping
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import re
import sys

from .grade import CASES, ROOT

DEFAULT_EXPERIMENT = 'duck-studio-benchmarks'
DEFAULT_STORE = ROOT.parent / 'runs' / '.mlflow'
KEY_TAG = 'benchmark.run_key'

COUNTERS = ('elapsed_s', 'remaining_s', 'peak_active_tasks', 'first_visible_pass_s', 'approval_s',
            'review_errors', 'failed_checks', 'worker_failures', 'review_rejections', 'exit_code')
FLAGS = ('approved', 'timed_out', 'partial_usage')
TOKEN_KEYS = ('prompt_tokens', 'completion_tokens', 'total_tokens')
PERCENTILES = ('n', 'p50', 'p95')
WORKFLOW_STATUSES = ('accepted', 'environment_blocked', 'worker_failed', 'review_failed', 'round_limit')
MODELS = ('Nanbeige4.2-3B-Q4_K_M.gguf', 'Inkling-2-Mini-UD-Q4_K_XL.gguf', 'dspark-Inkling-2-Mini-Q8_0.gguf')


class MissingMLflow(RuntimeError):
    pass


def _at(data, path):
    for key in path.split('.'):
        if not isinstance(data, Mapping):
            return None
        data = data.get(key)
    return data


def _metrics(result):
    fields = (*COUNTERS, *(f'tokens.{key}' for key in TOKEN_KEYS))
    booleans = list(FLAGS)
    for section in ('grade', 'first_visible_grade'):
        booleans.extend(f'{section}.{key}' for key in ('passed', 'acceptance.passed', 'heldout.passed'))
    telemetry = [
        'gpu.sampled_energy_wh', 'gpu.sample_period_s',
        'model_switches.completed_switches', 'model_switches.total_s',
        'tasks.completed_tasks', 'tasks.usage_rows', 'tasks.classified_work_usage_rows',
        'tasks.dependency_wait.planned_tasks_with_dependencies',
        'tasks.dependency_wait.observed_tasks', 'tasks.dependency_wait.total_blocked_task_s',
        'inference.client_requests', 'inference.server_requests',
        'inference.aggregate_output_per_workflow_s.server_requests_with_decode',
        'inference.aggregate_output_per_request_active_s.requests_with_interval',
        'inference.aggregate_output_per_request_active_s.requests_with_interval_and_usage',
        'inference.cache.requests', 'inference.cache.cached_prompt_tokens',
        'inference.cache.uncached_prompt_tokens', 'inference.cache.prompt_tokens',
        'inference.cache.hit_fraction',
    ]
    for section in ('tokens', 'rework', 'unclassified_work', 'tokens_per_completed_task'):
        telemetry.extend(f'tasks.{section}.{key}' for key in TOKEN_KEYS)
    for section in ('workflow', 'request_active'):
        telemetry.extend(f'inference.aggregate_output_per_{section}_s.{key}'
                         for key in ('tokens', 'seconds', 'tps'))
    distributions = ['model_switches.timing_s']
    for role in ('worker', 'planner'):
        distributions.extend(f'inference.server_by_role.{role}.{key}' for key in ('decode_tps', 'prefill_tps'))
    for source in ('pi', 'python'):
        distributions.extend(f'inference.client_by_source.{source}.{key}' for key in
                             ('latency_ms', 'ttft_ms', 'decode_tps', 'prefill_tps',
                              'prompt_context_fraction', 'total_context_fraction'))
    telemetry.extend(f'{field}.{percentile}' for field in distributions for percentile in PERCENTILES)
    fields += tuple(f'telemetry.{field}' for field in telemetry)
    metrics = {}
    for field in fields:
        value = _at(result, field)
        if type(value) in (int, float) and abs(value) <= sys.float_info.max and math.isfinite(value):
            metrics[field] = float(value)
    for field in booleans:
        value = _at(result, field)
        if isinstance(value, bool):
            metrics[field] = float(value)
    retries = result.get('retries')
    if isinstance(retries, dict) and all(type(value) is int and 0 <= value <= 86400 for value in retries.values()):
        metrics['retries_total'] = float(sum(retries.values()))
    return metrics


def _argument(command, flag):
    if isinstance(command, list) and flag in command[:-1]:
        value = command[command.index(flag) + 1]
        if isinstance(value, str):
            return value
    return ''


def _params(source):
    params = {'case': source['case'], 'workers': str(source['workers'])}
    if isinstance(source.get('planned'), bool):
        params['plan'] = 'live' if source['planned'] else 'fixed'
    if type(source.get('budget_s')) is int and 0 < source['budget_s'] <= 86400:
        params['budget_s'] = str(source['budget_s'])
    for field, pattern in (('revision', r'[0-9a-f]{40,64}'), ('fingerprint', r'[0-9a-f]{64}')):
        value = source.get(field)
        if isinstance(value, str) and re.fullmatch(pattern, value):
            params[field] = value
    for role in ('worker', 'planner'):
        command = _at(source, f'runtime.{role}')
        for field, flag in (('model', '-m'), ('draft_model', '--model-draft')):
            name = Path(_argument(command, flag)).name
            if name in MODELS:
                params[f'{role}.{field}'] = name
        for field, flag in (('context', '-c'), ('slots', '-np')):
            value = _argument(command, flag)
            if re.fullmatch(r'[1-9][0-9]{0,6}', value):
                params[f'{role}.{field}'] = value
        for field, flag in (('key_cache', '-ctk'), ('value_cache', '-ctv')):
            value = _argument(command, flag)
            if value in ('f16', 'f32', 'bf16', 'q8_0', 'q4_0', 'q4_1', 'iq4_nl', 'q5_0', 'q5_1'):
                params[f'{role}.{field}'] = value
    return params


def _read(path):
    if not path.is_file():
        return {}
    with path.open(encoding='utf-8') as stream:
        data = json.load(stream)
    if not isinstance(data, dict):
        raise ValueError(f'{path} must contain a JSON object')
    return data


def _benchmark(data):
    return data.get('case') in CASES and type(data.get('workers')) is int and data['workers'] in (1, 2, 4)


def _outcome(result):
    if not result:
        return 'incomplete', 'KILLED'
    if result.get('timed_out'):
        return 'timed_out', 'FAILED'
    if result.get('workflow_error') or result.get('exit_code') != 0:
        return 'workflow_failed', 'FAILED'
    if result.get('approved') is True and _at(result, 'grade.passed') is True:
        return 'delivered', 'FINISHED'
    return 'not_delivered', 'FAILED'


class Tracker:
    def __init__(self, tracking_uri=None, experiment=None):
        try:
            from mlflow.entities import Metric, Param, RunTag
            from mlflow.exceptions import MlflowException
            from mlflow.tracking import MlflowClient
        except ImportError as error:
            raise MissingMLflow("Install the optional MLflow dependencies with "
                                "'uv pip install -r pyproject.toml --extra tracking'.") from error
        self.metric, self.param, self.tag = Metric, Param, RunTag
        uri = tracking_uri or os.environ.get('MLFLOW_TRACKING_URI')
        options = {}
        if not uri:
            DEFAULT_STORE.mkdir(parents=True, exist_ok=True)
            uri = f'sqlite:///{DEFAULT_STORE / "tracking.db"}'
            options['artifact_location'] = (DEFAULT_STORE / 'artifacts').as_uri()
        self.client = MlflowClient(tracking_uri=uri)
        name = experiment or os.environ.get('MLFLOW_EXPERIMENT_NAME') or DEFAULT_EXPERIMENT
        current = self.client.get_experiment_by_name(name)
        if current is None:
            try:
                self.experiment_id = self.client.create_experiment(name, **options)
                return
            except MlflowException as error:
                if error.error_code != 'RESOURCE_ALREADY_EXISTS':
                    raise
                current = self.client.get_experiment_by_name(name)
        self.experiment_id = current.experiment_id

    def publish(self, directory):
        """Return the MLflow run ID, or None for a non-benchmark archive."""
        root = directory.resolve()
        manifest_path, result_path = root / 'manifest.json', root / 'result.json'
        manifest, result = _read(manifest_path), _read(result_path)
        source = manifest | result
        if not _benchmark(source):
            return None
        identity = source.get('benchmark_run_id')
        if not isinstance(identity, str) or not re.fullmatch(r'[0-9a-f]{32}', identity):
            identity = sha256(os.fsencode(root)).hexdigest()
        outcome, status = _outcome(result)
        tags = {KEY_TAG: identity, 'benchmark.outcome': outcome}
        workflow_status = result.get('workflow_status')
        if workflow_status in WORKFLOW_STATUSES:
            tags['benchmark.workflow_status'] = workflow_status
        start = (manifest_path if manifest else result_path).stat().st_mtime_ns // 1_000_000
        end = max(start, result_path.stat().st_mtime_ns // 1_000_000) if result else start
        runs = self.client.search_runs([self.experiment_id], filter_string=f"tags.`{KEY_TAG}` = '{identity}'",
                                       max_results=1)
        if runs:
            run = runs[0]
            if not result and run.data.tags.get('benchmark.outcome') not in (None, 'incomplete'):
                return run.info.run_id
        else:
            run = self.client.create_run(self.experiment_id, start_time=start, tags={KEY_TAG: identity},
                                         run_name=f"{source['case']}-{source['workers']}")
        run_id = run.info.run_id
        params = [self.param(key, value) for key, value in _params(source).items()
                  if key not in run.data.params]
        metrics = [self.metric(key, value, end, 0) for key, value in _metrics(result).items()
                   if run.data.metrics.get(key) != value]
        updates = [self.tag(key, value) for key, value in tags.items() if run.data.tags.get(key) != value]
        if params or metrics or updates:
            self.client.log_batch(run_id, metrics=metrics, params=params, tags=updates)
        if run.info.status != status or run.info.end_time != end:
            self.client.set_terminated(run_id, status=status, end_time=end)
        return run_id


def _directories(paths):
    seen = set()
    for path in paths:
        path = path.resolve()
        if path.is_file() and path.name in ('result.json', 'manifest.json'):
            candidates = [path.parent]
        elif path.is_dir():
            candidates = sorted({item.parent for name in ('manifest.json', 'result.json') for item in path.rglob(name)
                                 if 'workflow' not in item.relative_to(path).parts[:-1]})
        else:
            raise ValueError(f'Provide a result.json, manifest.json, run directory or block directory: {path}')
        for candidate in candidates:
            if candidate not in seen:
                seen.add(candidate)
                yield candidate


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('paths', type=Path, nargs='+', help='Saved run files, run directories or block directories')
    parser.add_argument('--tracking-uri')
    parser.add_argument('--experiment')
    args = parser.parse_args()
    published = 0
    failed = False
    try:
        tracker = Tracker(args.tracking_uri, args.experiment)
    except MissingMLflow as error:
        parser.exit(1, f'{error}\n')
    except Exception as error:
        parser.exit(1, f'MLflow setup failed: {type(error).__name__}\n')
    try:
        for directory in _directories(args.paths):
            try:
                run_id = tracker.publish(directory)
                if run_id:
                    published += 1
                    print(f'{directory}: {run_id}')
            except Exception as error:
                failed = True
                print(f'MLflow import failed for {directory}: {type(error).__name__}', file=sys.stderr)
    except ValueError as error:
        parser.exit(1, f'{error}\n')
    if not published and not failed:
        parser.exit(1, 'No benchmark results or manifests found.\n')
    return int(failed)


if __name__ == '__main__':
    raise SystemExit(main())
