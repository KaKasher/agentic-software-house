import codecs
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess

from .runtime import truncate_text

_TRUNCATED = '\n...[truncated]'
_SKIP_NAMES = frozenset({'.git', '__pycache__'})
_CACHE_EXCLUDES = '__pycache__/\n*.py[cod]\n.pytest_cache/\n.mypy_cache/\n'
_CHECKPOINT_REF = 'refs/worktree/house-checkpoint'


def is_test_path(name: str) -> bool:
    path = Path(name.lower())
    return (bool({'test', 'tests', '__tests__'}.intersection(path.parts))
            or path.name in {'tests.py', 'test.py', 'conftest.py'}
            or path.name.startswith('test_') or path.stem.endswith(('_test', '.test', '.spec')))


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
        exclude = self.repo / '.git' / 'info' / 'exclude'
        exclude.parent.mkdir(parents=True, exist_ok=True)
        existing = exclude.read_text(encoding='utf-8') if exclude.exists() else ''
        prefix = '' if not existing or existing.endswith('\n') else '\n'
        exclude.write_text(existing + prefix + _CACHE_EXCLUDES, encoding='utf-8')
        self._git(self.repo, 'config', 'user.name', 'Software House')
        self._git(self.repo, 'config', 'user.email', 'house@localhost')
        self._git(self.repo, 'add', '-A')
        self._git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'Seed')
        self.seed = self._git(self.repo, 'rev-parse', 'HEAD').stdout.strip()
        self.candidate = output / 'candidate'
        self._worktrees = (output / 'worktrees').resolve()
        self._tasks: dict[str, Path] = {}
        self._bases: dict[str, str] = {}
        self._commits: dict[str, str] = {}
        self._checkpoints: dict[str, tuple[str, str]] = {}
        self._touched_files: dict[str, set[str]] = {}
        self._new_worktree(self.candidate)

    @staticmethod
    def _git(directory, *args, check=True):
        return subprocess.run(['git', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
                               '-C', str(directory), *args],
                              text=True, encoding='utf-8', errors='replace',
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=check)

    def _new_worktree(self, path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._git(self.repo, 'worktree', 'add', '-q', '--detach', str(path), self.seed)

    def _task_path(self, task_id: str) -> Path:
        base = re.sub(r'[^A-Za-z0-9._-]+', '_', task_id)[:80].strip('._-') or 'task'
        used = {p.resolve() for p in self._tasks.values()}
        name = base
        suffix = 2
        while True:
            candidate = (self._worktrees / name).resolve()
            if candidate.parent != self._worktrees:
                raise ValueError(f'Unsafe worktree path for task {task_id!r}')
            if candidate not in used and not candidate.exists():
                return candidate
            name = f'{base}-{suffix}'
            suffix += 1

    def _is_ancestor(self, directory, commit: str) -> bool:
        result = self._git(directory, 'merge-base', '--is-ancestor', commit, 'HEAD', check=False)
        if result.returncode == 0:
            return True
        if result.returncode == 1:
            return False
        raise subprocess.CalledProcessError(result.returncode, result.args,
                                            result.stdout, result.stderr)

    def _changed_files(self, base: str, target: str) -> list[str]:
        result = self._git(self.repo, 'diff', '--name-only', '-z', base, target)
        return [path for path in result.stdout.split('\0') if path]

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
        existing = self._tasks.get(task_id)
        if existing is None:
            path = self._task_path(task_id)
            self._new_worktree(path)
            prev_head = None
        else:
            path = existing
            self._git(path, 'reset', '--hard', '-q', 'HEAD')
            self._git(path, 'clean', '-fdq')
            prev_head = self._git(path, 'rev-parse', 'HEAD').stdout.strip()
        try:
            for owner, commit in dependency_commits:
                if not self._is_ancestor(path, commit):
                    self._merge(path, owner, commit, resolve)
        except Exception:
            if existing is None:
                self._git(self.repo, 'worktree', 'remove', '--force', str(path), check=False)
            elif prev_head is not None:
                self._git(path, 'reset', '--hard', '-q', prev_head, check=False)
            raise
        self._tasks[task_id] = path
        base = self._git(path, 'rev-parse', 'HEAD').stdout.strip()
        self._bases[task_id] = base
        checkpoint = self._checkpoints.get(task_id)
        if checkpoint is not None and checkpoint[0] == base:
            self._git(path, 'read-tree', '--reset', '-u', checkpoint[1])
            self._git(path, 'reset', '-q', 'HEAD')
        return path

    def unassigned_changes(self, path: Path, owned_files: tuple[str, ...]) -> list[str]:
        # Include shell writes, deletions, staged edits and untracked files.
        changed = self._git(path, 'diff', '--no-renames', '--name-only', '-z', 'HEAD').stdout
        added = self._git(path, 'ls-files', '--others', '--exclude-standard', '-z').stdout
        return sorted(set((changed + added).split('\0')) - {''} - set(owned_files))

    def checkpoint_task(self, task_id: str, *, owned_files: tuple[str, ...] = ()) -> str | None:
        """Save unfinished changes as a worktree-local ref without advancing HEAD."""
        path = self._tasks[task_id]
        base = self._git(path, 'rev-parse', 'HEAD').stdout.strip()
        try:
            self._git(path, 'add', '-A')
            if owned_files:
                staged = self._git(path, 'diff', '--cached', '--no-renames', '--name-only', '-z').stdout
                outside = set(staged.split('\0')) - {''} - set(owned_files)
                if outside:
                    self._git(path, '--literal-pathspecs', 'reset', '-q', 'HEAD', '--', *outside)
            tree = self._git(path, 'write-tree').stdout.strip()
            if tree == self._git(path, 'rev-parse', 'HEAD^{tree}').stdout.strip():
                return None
            commit = self._git(path, 'commit-tree', tree, '-p', base,
                               '-m', 'Unfinished task checkpoint').stdout.strip()
            self._git(path, 'update-ref', _CHECKPOINT_REF, commit)
            self._checkpoints[task_id] = (base, commit)
            return commit
        finally:
            self._git(path, 'reset', '-q', 'HEAD')

    def commit_task(self, task_id) -> str:
        path = self._tasks[task_id]
        self._git(path, 'add', '-A')
        staged = self._git(path, 'diff', '--cached', '--quiet', check=False)
        if staged.returncode == 1:
            self._git(path, 'commit', '-q', '-m', 'Task changes')
        elif staged.returncode != 0:
            raise subprocess.CalledProcessError(staged.returncode, staged.args,
                                                staged.stdout, staged.stderr)
        commit = self._git(path, 'rev-parse', 'HEAD').stdout.strip()
        self._commits[task_id] = commit
        self._touched_files.setdefault(task_id, set()).update(
            self._changed_files(self._bases[task_id], commit)
        )
        self._checkpoints.pop(task_id, None)
        return commit

    def task_diff(self, task_id: str, commit: str | None = None, *, max_chars: int = 16000) -> str:
        target = commit if commit is not None else self._commits[task_id]
        diff = self._git(self.repo, 'diff', '--no-color', self._bases[task_id], target).stdout
        return _bound_text(diff, max_chars)

    def task_cumulative_diff(self, task_id: str, commit: str | None = None, *, max_chars: int = 16000) -> str:
        files = self.task_files(task_id)
        if not files:
            return ''
        target = commit if commit is not None else self._commits[task_id]
        diff = self._git(self.repo, 'diff', '--no-color', self.seed, target, '--', *files).stdout
        return _bound_text(diff, max_chars)

    def task_files(self, task_id: str, commit: str | None = None) -> list[str]:
        if commit is None and task_id in self._touched_files:
            return sorted(self._touched_files[task_id])
        target = commit if commit is not None else self._commits[task_id]
        return self._changed_files(self._bases[task_id], target)

    def review_evidence(self, *, max_chars: int = 24000) -> str:
        """Show the changed paths and share the diff budget across implementation files first."""
        head = self._git(self.candidate, 'rev-parse', 'HEAD').stdout.strip()
        paths = self._changed_files(self.seed, head)
        if not paths:
            return 'No changed files.'

        paths.sort(key=is_test_path)
        inventory = _bound_text('Changed files:\n' + '\n'.join(paths), max_chars // 5)
        chunks = [inventory, 'Diff excerpts (omitted lines are not evidence of missing code):']
        remaining = max_chars - sum(len(chunk) + 1 for chunk in chunks)
        # Limit git invocations even for large generated trees. Literal pathspecs keep filenames inert.
        shown = paths[:64]
        sources = sum(not is_test_path(name) for name in shown)
        for i, name in enumerate(shown):
            if remaining < 100:
                break
            if i < sources:
                reserve = remaining // 6 if sources < len(shown) else 0
                limit = (remaining - reserve) // (sources - i)
            else:
                limit = remaining // (len(shown) - i)
            diff = self._git(self.repo, '--literal-pathspecs', 'diff', '--no-color', '--no-renames',
                             self.seed, head, '--', name).stdout
            chunk = _bound_text(diff, limit)
            chunks.append(chunk)
            remaining -= len(chunk) + 1
        return _bound_text('\n'.join(chunks), max_chars)

    def candidate_diff(self, *, max_chars: int = 24000) -> str:
        diff = self._git(self.candidate, 'diff', '--no-color', self.seed, 'HEAD').stdout
        return _bound_text(diff, max_chars)

    def integrate(self, commits: list[tuple[str, str]], resolve=None) -> str:
        self._git(self.repo, 'worktree', 'remove', '--force', str(self.candidate))
        self._new_worktree(self.candidate)
        for task_id, commit in commits:
            if not self._is_ancestor(self.candidate, commit):
                self._merge(self.candidate, task_id, commit, resolve)
        return self._git(self.candidate, 'rev-parse', 'HEAD').stdout.strip()


def _bound_text(text: str, max_chars: int) -> str:
    return truncate_text(text, max_chars, suffix=_TRUNCATED)


def _truncate_utf8(text: str, limit: int) -> str:
    raw = text.encode('utf-8')
    if len(raw) <= limit:
        return text
    if limit <= 0:
        return ''
    return raw[:limit].decode('utf-8', errors='ignore')


def snapshot_tree(root: Path, *, max_files: int = 40, max_bytes: int = 32000) -> str:
    root = Path(root)
    files = []
    stack = [root]
    while stack:
        current = stack.pop()
        with os.scandir(current) as entries:
            for entry in entries:
                if entry.name in _SKIP_NAMES:
                    continue
                try:
                    info = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISDIR(info.st_mode):
                    stack.append(Path(entry.path))
                elif stat.S_ISREG(info.st_mode):
                    rel = Path(entry.path).relative_to(root).as_posix()
                    files.append((rel, Path(entry.path), info.st_size))
    if not files:
        return '(empty repository)'
    files.sort(key=lambda item: item[0])

    marker_len = len(_TRUNCATED.encode('utf-8'))
    limit = max(0, max_files)
    parts = []
    used = 0
    truncated = len(files) > limit
    for rel, path, size in files[:limit]:
        header = f'--- {rel} ---\n'
        sep = '\n' if parts else ''
        prefix_bytes = len((sep + header).encode('utf-8'))
        remaining = max_bytes - used - prefix_bytes
        if remaining <= 0:
            truncated = True
            break
        read_limit = min(size, max(remaining, 8192))
        with path.open('rb') as handle:
            sample = handle.read(read_limit)
        if b'\x00' in sample:
            body = f'(binary, {size} bytes)\n'
            file_truncated = False
        else:
            try:
                decoder = codecs.getincrementaldecoder('utf-8')()
                text = decoder.decode(sample, final=len(sample) == size)
            except UnicodeDecodeError:
                body = f'(binary, {size} bytes)\n'
                file_truncated = False
            else:
                if text and not text.endswith('\n'):
                    text += '\n'
                body = text
                file_truncated = len(sample) < size
        body_bytes = body.encode('utf-8')
        if len(body_bytes) > remaining or file_truncated:
            clipped = _truncate_utf8(body, remaining)
            parts.append(sep + header + clipped)
            used += prefix_bytes + len(clipped.encode('utf-8'))
            truncated = True
            break
        parts.append(sep + header + body)
        used += prefix_bytes + len(body_bytes)

    output = ''.join(parts)
    if truncated:
        if max_bytes <= marker_len:
            return _truncate_utf8(output, max_bytes)
        return _truncate_utf8(output, max_bytes - marker_len) + _TRUNCATED
    return output
