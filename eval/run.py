"""Run one bounded experiment. Compare matched runs with python -m eval.compare."""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import time
from uuid import uuid4

from house.servers import inkling_spec, nanbeige_spec
from house.runtime import read_ndjson, terminate_process_group
from .grade import CASES, ROOT, git, grade
from .telemetry import collect, read_report, sample_gpu

BUDGET = 2700
PROJECT = ROOT.parent


def command(case, workers, out, planned):
    fixture = ROOT / case
    args = [sys.executable, '-u', '-m', 'house', '--backend', 'live', '--manage-servers',
            '--escalate-with-planner', '--planner-timeout', '180', '--workers', str(workers), '--server-slots', '4',
            '--pi-context', '65536', '--pi-kv-cache', 'q4_0', '--rounds', '6',
            '--brief', str(fixture / 'brief.md'), '--reviewer-tests',
            '--reviewer-suite', str(fixture / 'acceptance.py'), '--out', str(out)]
    if not planned:
        args += ['--plan-file', str(fixture / 'plan.json')]
    if (fixture / 'seed').exists():
        args += ['--seed', str(fixture / 'seed')]
    return args


def runtime_info():
    worker = nanbeige_spec(PROJECT, workers=4, context_per_slot=65536, kv_quant='q4_0').command
    planner = inkling_spec(PROJECT).command
    files = {}
    for name in (worker[0], worker[2], planner[0], planner[2], planner[planner.index('--model-draft') + 1]):
        info = (PROJECT / name).stat()
        files[name] = [info.st_size, info.st_mtime_ns]
    gpu = None
    if shutil.which('nvidia-smi'):
        try:
            gpu = subprocess.check_output(['nvidia-smi', '--query-gpu=name,uuid,driver_version,memory.total',
                                           '--format=csv,noheader'], text=True, timeout=5).strip()
        except (OSError, subprocess.SubprocessError):
            pass
    return dict(worker=worker, planner=planner, files=files, gpu=gpu, python=sys.version)


def fingerprint(case):
    digest = hashlib.sha256()
    for folder in (ROOT / case, PROJECT / 'house', PROJECT / 'harness/pi', PROJECT / 'config'):
        for path in sorted(folder.rglob('*')):
            if {'__pycache__', 'node_modules'} & set(path.parts) or not path.is_file():
                continue
            digest.update(str(path.relative_to(PROJECT)).encode() + b'\0')
            digest.update(hashlib.sha256(path.read_bytes()).digest())
    for path in sorted(ROOT.glob('*.py')):
        digest.update(path.read_bytes())
    return digest.hexdigest()


def summarize(out, case, telemetry=None):
    report = read_report(out / 'report.json')
    events = read_ndjson(out / 'events.jsonl')
    checks = [e for e in events if e['type'] == 'check_finished']
    starts = Counter(e['task_id'] for e in events if e['type'] == 'task_started')
    active = set()
    peak = 0
    for event in events:
        if event['type'] == 'task_started':
            active.add(event['task_id'])
            peak = max(peak, len(active))
        elif event['type'] in ('task_completed', 'task_failed'):
            active.discard(event['task_id'])
    tokens = report.get('usage', {}).get('total')
    if tokens is None:
        if telemetry is None:
            telemetry = collect(out)['summary']
        tokens = telemetry['tasks']['tokens']
    repo = out / 'repo'
    def saved_commit(name):
        if not repo.is_dir():
            return None
        ref = subprocess.run(['git', '-C', repo, 'rev-parse', '--verify', '-q', f'refs/bench/{name}'],
                             capture_output=True, text=True)
        return ref.stdout.strip() or None

    commit = report.get('commit') or saved_commit('integrated')
    first = saved_commit('first-visible-pass')
    grading = first_grade = grade_error = None
    try:
        if commit:
            grading = grade(case, repo, commit)
        if first:
            first_grade = grading if first == commit else grade(case, repo, first)
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        grade_error = str(error)
    return {
        'peak_active_tasks': peak,
        'approved': report.get('success', False),
        'workflow_status': report.get('status'),
        'review_errors': sum(e['type'] == 'review_error' for e in events),
        'first_visible_pass_s': next((e['seconds'] for e in checks if e['data']['passed']), None),
        'approval_s': next((e['seconds'] for e in events if e['type'] == 'final_reviewed'
                            and e['data']['accepted']), None),
        'failed_checks': sum(not e['data']['passed'] for e in checks),
        'worker_failures': sum(e['type'] == 'task_failed' for e in events),
        'review_rejections': sum(e['type'] == 'final_reviewed' and not e['data']['accepted'] for e in events),
        'retries': {task: count - 1 for task, count in starts.items()},
        'tokens': tokens, 'partial_usage': not report.get('usage', {}).get('total'),
        'grade': grading, 'first_visible_grade': first_grade, 'grade_error': grade_error,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('case', choices=CASES)
    parser.add_argument('--workers', type=int, choices=(1, 2, 4), required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--planned', action='store_true', help='Let the lead plan instead of replaying the DAG')
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--track', action='store_true', help='Log the saved summary to MLflow')
    args = parser.parse_args()
    root = args.out.resolve()
    out = root / 'workflow'
    cmd = command(args.case, args.workers, out, args.planned)
    if args.dry_run:
        print(shlex.join(cmd))
        return 0
    runtime = runtime_info()
    root.mkdir(parents=True, exist_ok=False)
    manifest = dict(runtime=runtime, case=args.case, workers=args.workers, planned=args.planned, budget_s=BUDGET,
                    command=cmd, revision=git(PROJECT, 'rev-parse', 'HEAD'),
                    fingerprint=fingerprint(args.case), status=git(PROJECT, 'status', '--short'),
                    benchmark_run_id=uuid4().hex)
    (root / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    console = root / 'console.log'
    gpu_csv = root / 'gpu-samples.csv'
    timed_out = False
    exit_code = None
    workflow_error = None
    with console.open('w') as log:
        started = time.monotonic()
        try:
            with sample_gpu(gpu_csv):
                proc = subprocess.Popen(cmd, cwd=PROJECT, stdout=log, stderr=subprocess.STDOUT,
                                        start_new_session=True)
                try:
                    proc.wait(timeout=BUDGET)
                except subprocess.TimeoutExpired:
                    timed_out = True
                finally:
                    if proc.poll() is None:
                        terminate_process_group(proc, timeout=15)
                    exit_code = proc.returncode
                    elapsed = round(time.monotonic() - started, 3)
        except (OSError, KeyboardInterrupt) as error:
            workflow_error = str(error) or type(error).__name__
            elapsed = round(time.monotonic() - started, 3)
    telemetry = collect(out, elapsed_s=elapsed, gpu_csv=gpu_csv, console=console)
    (root / 'telemetry.json').write_text(json.dumps(telemetry, indent=2) + '\n')
    metrics = telemetry['summary']
    result = dict(manifest, elapsed_s=elapsed, remaining_s=max(0, BUDGET - elapsed),
                  timed_out=timed_out, exit_code=exit_code, workflow_error=workflow_error,
                  telemetry=metrics, **summarize(out, args.case, metrics))
    (root / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
    print(root / 'result.json')
    if args.track or os.environ.get('BENCHMARK_MLFLOW') == '1':
        from .tracking import MissingMLflow, Tracker

        try:
            print(f'MLflow run {Tracker().publish(root)}')
        except MissingMLflow as error:
            print(error, file=sys.stderr)
        except Exception as error:
            print(f'MLflow tracking failed ({type(error).__name__}). '
                  f'Import {root} with python -m eval.tracking after restoring tracking access.',
                  file=sys.stderr)
    return 0 if (not workflow_error and not timed_out and exit_code == 0
                 and (result['grade'] or {}).get('passed')) else 1


if __name__ == '__main__':
    raise SystemExit(main())
