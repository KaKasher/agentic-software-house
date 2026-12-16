"""Run a single Python check against an isolated, read-only snapshot."""
from contextlib import contextmanager
import io
import subprocess
import tarfile
from tempfile import TemporaryDirectory


@contextmanager
def snapshot(repo, commit):
    archive = subprocess.check_output(['git', '-C', repo, 'archive', '--format=tar', commit])
    with TemporaryDirectory() as tree:
        with tarfile.open(fileobj=io.BytesIO(archive)) as files:
            files.extractall(tree, filter='data')
        yield tree


def run_python_check(tree, script, *, timeout=60):
    # Expose just one suite and the candidate. Keep writes in private tmpfs.
    command = [
        'bwrap', '--unshare-all', '--die-with-parent', '--new-session',
        '--clearenv', '--setenv', 'PATH', '/usr/bin', '--setenv', 'PYTHONDONTWRITEBYTECODE', '1',
        '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
        '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc',
        '--tmpfs', '/tmp', '--ro-bind', tree, '/work', '--chdir', '/work',
        '--ro-bind', script, '/check.py', 'python3', '-I', '/check.py',
    ]
    try:
        p = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.STDOUT, timeout=timeout)
    except subprocess.TimeoutExpired:
        return {'passed': False, 'output': f'Suite timed out after {timeout:g}s'}
    output = p.stdout.decode(errors='replace')
    if output.startswith('bwrap:'):
        raise RuntimeError(output)
    return {'passed': p.returncode == 0, 'exit_code': p.returncode, 'output': output[-8000:]}
