"""Offline grading for the Duck Studio benchmarks."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

from house.python_checks import run_python_check, snapshot

ROOT = Path(__file__).resolve().parent
CASES = ('warehouse', 'reconciliation', 'inventory')


def git(repo, *args):
    return subprocess.check_output(['git', '-C', repo, *args]).decode().strip()


def score(case, tree):
    names = ('acceptance', 'heldout')
    results = {name: run_python_check(tree, ROOT / case / (name + '.py')) for name in names}
    return {**results, 'passed': all(r['passed'] for r in results.values())}


def grade(case, repo, revision):
    commit = git(repo, 'rev-parse', '--verify', '--end-of-options', revision + '^{commit}')
    with snapshot(repo, commit) as tree:
        return {'case': case, 'commit': commit, **score(case, tree)}


def controls(case):
    fixture = ROOT / case
    with TemporaryDirectory() as temp:
        tree = Path(temp)
        results = {'empty': score(case, tree)}
        if (fixture / 'seed').exists():
            results['seed'] = score(case, fixture / 'seed')
        shutil.copytree(fixture / 'reference', tree, dirs_exist_ok=True)
        results['reference'] = score(case, tree)
        subprocess.run(['git', 'apply', fixture / 'defect.patch'], cwd=tree, check=True)
        results['defect'] = score(case, tree)
    for variant, result in results.items():
        actual = (result['acceptance']['passed'], result['heldout']['passed'])
        expected = (variant in ('reference', 'defect'), variant == 'reference')
        if actual != expected:
            raise RuntimeError(f'{case}/{variant}: expected {expected}, got {result}')
    return results


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('case', choices=CASES)
    parser.add_argument('repo', type=Path, nargs='?', default=Path.cwd())
    parser.add_argument('revision', nargs='?', default='HEAD')
    parser.add_argument('--controls', action='store_true')
    args = parser.parse_args()
    if args.controls:
        print(json.dumps(controls(args.case), indent=2))
        return 0
    result = grade(args.case, args.repo, args.revision)
    print(json.dumps(result, indent=2))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
