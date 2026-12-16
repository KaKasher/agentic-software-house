import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from threading import Lock
import tomllib

from .runtime import REPO_ROOT, terminate_process_group


_PROBE = REPO_ROOT / 'harness/pi/probe-environment.mjs'
_REGISTRY_REQUIREMENT = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.\[\],<>=!~*+; "\'(): \t-]*')


class EnvironmentSetupError(Exception):
    pass


def _read_manifest(worktree: Path, name: str) -> str | None:
    path = worktree / name
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise EnvironmentSetupError(f'{name} must be a regular file in the project root')
    try:
        return path.read_text(encoding='utf-8') if path.is_file() else None
    except (OSError, UnicodeError) as error:
        raise EnvironmentSetupError(f'Cannot read {name}: {error}') from error


def python_requirements(worktree: Path) -> tuple[str, ...]:
    """Resolve the project's declared registry requirements, with a lock taking precedence."""
    for name in ('requirements.lock', 'requirements.txt'):
        manifest = _read_manifest(worktree, name)
        if manifest is not None:
            requirements = [line.split('#', 1)[0].strip() for line in manifest.splitlines()]
            break
    else:
        manifest = _read_manifest(worktree, 'pyproject.toml')
        try:
            project = tomllib.loads(manifest or '').get('project', {})
        except tomllib.TOMLDecodeError as error:
            raise EnvironmentSetupError(f'Invalid pyproject.toml: {error}') from error
        if not isinstance(project, dict):
            raise EnvironmentSetupError('pyproject.toml project must be a table')
        requirements = project.get('dependencies', [])
        if not isinstance(requirements, list) or not all(isinstance(item, str) for item in requirements):
            raise EnvironmentSetupError('pyproject.toml project.dependencies must list requirement strings')
    requirements = tuple(sorted(set(filter(None, requirements))))
    for requirement in requirements:
        if not _REGISTRY_REQUIREMENT.fullmatch(requirement):
            raise EnvironmentSetupError(f'Unsupported requirement {requirement!r}. Declare registry package names and versions.')
    return requirements


class RunEnvironment:
    """Prepare immutable dependency targets shared by workers and checks in this run."""

    def __init__(self, output: Path, emit=print):
        self.root = output / 'environment'
        self.emit = emit
        self.capabilities: dict = {}
        self._lock = Lock()

    def probe(self, worktree: Path, packages: Path | None = None) -> dict:
        args = ['node', str(_PROBE)]
        if packages is not None:
            args.append(str(packages))
        try:
            result = subprocess.run(args, cwd=worktree, stdin=subprocess.DEVNULL,
                                    capture_output=True, text=True, timeout=15, check=True)
            capabilities = json.loads(result.stdout)
            if not isinstance(capabilities, dict) or not isinstance(capabilities.get('tools'), dict):
                raise ValueError('invalid probe result')
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            self.emit(f'Worker environment probe unavailable: {error}')
            return {}
        return capabilities

    def prepare(self, worktree: Path) -> Path | None:
        requirements = python_requirements(worktree)
        if not requirements:
            return None
        tools = self.capabilities.get('tools', {})
        interpreter = tools.get('python3') or tools.get('python')
        if not interpreter:
            raise EnvironmentSetupError('Python dependencies require a probed Python interpreter')
        version = self.capabilities.get('versions', {}).get('python3') or self.capabilities.get('versions', {}).get('python')
        key = hashlib.sha256(json.dumps([interpreter, version, requirements]).encode()).hexdigest()
        target = self.root / key
        with self._lock:
            if not target.is_dir():
                self._install(target, interpreter, requirements)
        return target

    def _install(self, target: Path, interpreter: str, requirements: tuple[str, ...]) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        uv = shutil.which('uv')
        if uv is None:
            raise EnvironmentSetupError('Python dependency setup needs uv on the simulator host')
        self.emit(f'Preparing shared Python dependencies ({len(requirements)} declared)')
        with TemporaryDirectory(prefix='prepare-', dir=self.root) as scratch:
            staging = Path(scratch)
            manifest = staging / 'requirements.txt'
            manifest.write_text('\n'.join(requirements) + '\n', encoding='utf-8')
            packages = staging / 'packages'
            command = [
                uv, '--no-config', '--no-python-downloads', '--cache-dir', str(self.root / 'downloads'),
                'pip', 'install', '--python', interpreter, '--target', str(packages),
                '--only-binary', ':all:', '--requirement', str(manifest),
            ]
            env = {name: os.environ[name] for name in (
                'PATH', 'LANG', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy',
                'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'UV_DEFAULT_INDEX', 'UV_INDEX_URL',
            ) if name in os.environ}
            env.update(HOME=str(staging), UV_NO_PROGRESS='1')
            try:
                with subprocess.Popen(command, cwd=staging, env=env, stdin=subprocess.DEVNULL,
                                      stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                      start_new_session=os.name == 'posix') as process:
                    try:
                        output, _ = process.communicate(timeout=120)
                    except BaseException:
                        terminate_process_group(process, timeout=0.5)
                        raise
                    if process.returncode:
                        raise EnvironmentSetupError(f'Python dependency setup failed:\n{output[-3000:]}')
            except (OSError, subprocess.TimeoutExpired) as error:
                raise EnvironmentSetupError(f'Python dependency setup failed: {error}') from error
            packages.mkdir(exist_ok=True)
            resolved = sorted(
                f'{dist.metadata["Name"]}=={dist.version}'
                for dist in importlib.metadata.distributions(path=[str(packages)])
            )
            (packages / 'house-resolved-requirements.txt').write_text(
                '\n'.join(resolved) + '\n', encoding='utf-8',
            )
            packages.rename(target)

    @staticmethod
    def check_env(worktree: Path, packages: Path | None) -> dict[str, str]:
        python_paths = [str(worktree / 'src')]
        env = {}
        if packages is not None:
            python_paths.append(str(packages))
            env['PATH'] = os.pathsep.join((str(packages / 'bin'), os.defpath, os.environ.get('PATH', '')))
        if existing := os.environ.get('PYTHONPATH'):
            python_paths.append(existing)
        env['PYTHONPATH'] = os.pathsep.join(python_paths)
        return env
