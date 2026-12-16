"""Run one sequential, order-balanced block of fixed-plan GPU experiments."""
import argparse
from datetime import datetime
import json
from pathlib import Path
import subprocess
import sys

from .compare import compare
from .grade import CASES
from .run import PROJECT, fingerprint, runtime_info


def schedule():
    counts = (1, 2, 4)
    for index, case in enumerate(CASES):
        yield case, counts[index:] + counts[:index]


def log(message):
    print(datetime.now().astimezone().isoformat(timespec='seconds'), message, flush=True)


def batch(root):
    root.mkdir(exist_ok=True, parents=True)
    runtime = runtime_info()
    sources = {case: fingerprint(case) for case in CASES}
    for case, order in schedule():
        results = []
        for workers in order:
            target = root / f'{case}-{workers}'
            result = target / 'result.json'
            if not result.exists():
                if target.exists():
                    raise RuntimeError(f'Incomplete run at {target}. Preserve it before restarting.')
                if runtime_info() != runtime or fingerprint(case) != sources[case]:
                    raise RuntimeError('Runtime or benchmark changed during the batch')
                log(f'Starting {target.name}')
                process = subprocess.run([sys.executable, '-m', 'eval.run', case,
                                          '--workers', str(workers), '--out', target], cwd=PROJECT)
                if not result.is_file():
                    raise RuntimeError(f'{target.name} exited {process.returncode} without a result')
            run = json.loads(result.read_text())
            if (run['case'] != case or run['workers'] != workers or run['planned']
                    or run['runtime'] != json.loads(json.dumps(runtime)) or run['fingerprint'] != sources[case]):
                raise RuntimeError(f'Incompatible result at {target}')
            if not run['timed_out'] and not (target / 'workflow/report.json').exists():
                raise RuntimeError(f'Workflow failed before reporting. Inspect {target / "console.log"}')
            results.append(run)
            log(f"{target.name} elapsed={run['elapsed_s']}s timeout={run['timed_out']} "
                f"approved={run['approved']} correct={(run['grade'] or {}).get('passed')}")
        (root / f'{case}.json').write_text(json.dumps(compare(results), indent=2) + '\n')
    log('Batch complete')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('out', type=Path, help='New or resumable batch directory')
    batch(parser.parse_args().out.resolve())
