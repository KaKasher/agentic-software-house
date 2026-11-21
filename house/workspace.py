from pathlib import Path
import shutil
import subprocess


class GitConflict(Exception):
    def __init__(self, task_id, paths, diff=''):
        self.task_id = task_id
        self.paths = paths
        self.diff = diff
        super().__init__(f"Git conflict in {task_id}: {', '.join(paths)}")


class Workspace:
    def __init__(self, source: Path, output: Path):
        source = Path(source).resolve()
        output = Path(output).resolve()
        if not source.is_dir():
            raise ValueError("source must be a directory")
        if output == source or source in output.parents:
            raise ValueError("output must be outside the source directory")
        output.mkdir(parents=True, exist_ok=False)
        self.output = output
        self.repo = output / "repo"
        shutil.copytree(source, self.repo, symlinks=True,
                        ignore=shutil.ignore_patterns('.git', '__pycache__'))
        self._git(self.repo, 'init', '-q')
        self._git(self.repo, 'config', 'user.name', 'Software House')
        self._git(self.repo, 'config', 'user.email', 'house@localhost')
        self._git(self.repo, 'add', '-A')
        self._git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'Seed')
        self.seed = self._git(self.repo, 'rev-parse', 'HEAD').stdout.strip()
        self.candidate = output / 'candidate'
        self._counter = 0
        self._tasks = {}
        self._new_worktree(self.candidate)

    @staticmethod
    def _git(directory, *args, check=True):
        return subprocess.run(['git', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
                               '-C', str(directory), *args],
                              text=True, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, check=check)

    def _new_worktree(self, path):
        self._git(self.repo, 'worktree', 'add', '-q', '--detach', str(path), self.seed)

    def _merge(self, directory, task_id, commit, resolve=None):
        result = self._git(directory, 'merge', '--no-edit', '--no-ff', commit, check=False)
        if result.returncode == 0:
            return
        paths_result = self._git(directory, 'diff', '--name-only', '--diff-filter=U', '-z')
        paths = [p for p in paths_result.stdout.split('\0') if p]
        if not paths:
            self._git(directory, 'merge', '--abort', check=False)
            raise subprocess.CalledProcessError(result.returncode, result.args,
                                                result.stdout, result.stderr)
        diff = self._git(directory, 'diff', '--cc').stdout[:4000]
        try:
            if resolve is not None and resolve(task_id, directory, paths):
                self._git(directory, 'add', '-A')
                staged = self._git(directory, 'diff', '--cached', '--check', check=False)
                if staged.returncode == 0:
                    self._git(directory, 'commit', '-q', '--no-edit')
                    return
        except Exception:
            self._git(directory, 'merge', '--abort', check=False)
            raise
        self._git(directory, 'merge', '--abort', check=False)
        raise GitConflict(task_id, paths, diff)

    def start_task(self, task_id, dependency_commits, resolve=None):
        self._counter += 1
        path = self.output / f'worker-{self._counter}'
        self._new_worktree(path)
        for owner, commit in dependency_commits:
            self._merge(path, owner, commit, resolve)
        self._tasks[task_id] = path
        return path

    def commit_task(self, task_id) -> str:
        path = self._tasks[task_id]
        self._git(path, 'add', '-A')
        staged = self._git(path, 'diff', '--cached', '--quiet', check=False)
        if staged.returncode == 1:
            self._git(path, 'commit', '-q', '-m', 'Task changes')
        elif staged.returncode != 0:
            raise subprocess.CalledProcessError(staged.returncode, staged.args,
                                                staged.stdout, staged.stderr)
        return self._git(path, 'rev-parse', 'HEAD').stdout.strip()

    def integrate(self, commits: list[tuple[str, str]], resolve=None) -> str:
        self._git(self.repo, 'worktree', 'remove', '--force', str(self.candidate))
        self._new_worktree(self.candidate)
        for task_id, commit in commits:
            self._merge(self.candidate, task_id, commit, resolve)
        return self._git(self.candidate, 'rev-parse', 'HEAD').stdout.strip()
