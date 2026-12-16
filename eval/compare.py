"""Compare one matched block. Speedups require approved, independently passing runs."""
import argparse
import json
from pathlib import Path


def compare(results):
    runs = {r['workers']: r for r in results}
    if len(runs) != len(results) or 1 not in runs or len(runs) < 2:
        raise ValueError('Provide one serial run and one run per parallel worker count')
    if any(r['runtime'] != runs[1]['runtime'] for r in results):
        raise ValueError('Mismatched hardware, models or serving configuration')
    if len({(r['case'], r['fingerprint'], r['planned'], r['budget_s']) for r in results}) != 1:
        raise ValueError('Mismatched benchmark, source, planning mode or budget')

    def passed(r):
        return bool(r['approved'] and not r['timed_out'] and not r.get('workflow_error') and r['exit_code'] == 0
                    and (r['grade'] or {}).get('passed'))

    baseline = runs[1]
    rows = []
    for workers, run in sorted(runs.items()):
        valid = passed(baseline) and passed(run)
        seconds = run['elapsed_s']
        speedup = baseline['elapsed_s'] / seconds if valid and seconds > 0 else None
        telemetry = run.get('telemetry')
        energy = (telemetry or {}).get('gpu', {}).get('sampled_energy_wh')
        rows.append(dict(workers=workers, passed=passed(run), timed_out=run['timed_out'],
                         elapsed_s=seconds, peak_active_tasks=run['peak_active_tasks'],
                         first_visible_pass_s=run['first_visible_pass_s'],
                         speedup=round(speedup, 3) if speedup is not None else None,
                         parallel_efficiency=round(speedup / workers, 3) if speedup is not None else None,
                         sampled_energy_wh_per_completed_project=energy if passed(run) else None,
                         saved_s=round(baseline['elapsed_s'] - seconds, 3) if valid else None,
                         tokens=run['tokens'], partial_usage=run['partial_usage'],
                         telemetry=telemetry))
    return rows


def dashboard(results, *, title=None, description=None):
    """Export a matched block without host paths, raw logs or grader output."""
    rows = compare(results)
    runs = []
    for row, result in zip(rows, sorted(results, key=lambda r: r['workers']), strict=True):
        tokens = row['tokens'] or {}
        telemetry = row['telemetry'] or {}
        rate = telemetry.get('inference', {}).get('aggregate_output_per_workflow_s') or {}
        runs.append({
            'id': f"{result['case']}-{row['workers']}",
            'case': result['case'],
            'plan': 'live' if result['planned'] else 'fixed',
            **{key: row[key] for key in ('workers', 'elapsed_s', 'passed', 'timed_out',
                                         'first_visible_pass_s', 'peak_active_tasks', 'partial_usage')},
            'approved': result['approved'],
            'graded_pass': (result['grade'] or {}).get('passed'),
            'first_visible_graded_pass': (result.get('first_visible_grade') or {}).get('passed'),
            'approval_s': result.get('approval_s'),
            'review_rejections': result.get('review_rejections'),
            'retries': sum(result['retries'].values()) if result.get('retries') is not None else None,
            'output_tps': rate.get('tps'),
            'completion_tokens': tokens.get('completion_tokens'),
            'prompt_tokens': tokens.get('prompt_tokens'),
            'energy_wh': telemetry.get('gpu', {}).get('sampled_energy_wh'),
        })
    return {
        'title': title or f"{runs[0]['case'].capitalize()} benchmark",
        'description': description or 'One run per worker limit, with matched runtime and benchmark settings.',
        'runs': runs,
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('runs', type=Path, nargs='+')
    parser.add_argument('--dashboard', type=Path, help='Write a Duck Studio JSON export')
    parser.add_argument('--title')
    parser.add_argument('--description')
    args = parser.parse_args()
    results = [json.loads((d / 'result.json').read_text()) for d in args.runs]
    if args.dashboard:
        data = dashboard(results, title=args.title, description=args.description)
        args.dashboard.write_text(json.dumps(data, indent=2, allow_nan=False) + '\n')
    elif args.title or args.description:
        parser.error('--title and --description require --dashboard')
    else:
        print(json.dumps(compare(results), indent=2))
