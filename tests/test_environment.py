from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from house.environment import EnvironmentSetupError, RunEnvironment, python_requirements


class RunEnvironmentTests(unittest.TestCase):
    def test_requirements_lock_takes_precedence_and_urls_are_rejected(self):
        with TemporaryDirectory() as temp:
            path = Path(temp)
            (path / 'pyproject.toml').write_text('[project]\ndependencies = ["pytest>=8"]\n')
            self.assertEqual(python_requirements(path), ('pytest>=8',))
            (path / 'requirements.txt').write_text('pytest>=7\n')
            (path / 'requirements.lock').write_text('pytest==8.3.5 # selected\n')
            self.assertEqual(python_requirements(path), ('pytest==8.3.5',))
            (path / 'requirements.lock').write_text('pkg @ https://example.test/pkg.whl\n')
            with self.assertRaisesRegex(EnvironmentSetupError, 'Unsupported requirement'):
                python_requirements(path)

    def test_workers_share_one_environment_per_dependency_set(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            worktrees = [root / 'first', root / 'second']
            for path in worktrees:
                path.mkdir()
                (path / 'requirements.lock').write_text('pytest==8.3.5\n')
            environment = RunEnvironment(root)
            environment.capabilities = {'tools': {'python3': '/usr/bin/python3'}}
            with patch.object(environment, '_install', side_effect=lambda path, *_: path.mkdir(parents=True)) as install:
                with ThreadPoolExecutor(max_workers=2) as pool:
                    first, second = pool.map(environment.prepare, worktrees)
                self.assertEqual(first, second)
                self.assertEqual(install.call_count, 1)
                python_path = environment.check_env(worktrees[0], first)['PYTHONPATH'].split(os.pathsep)
                self.assertEqual(python_path[:2], [str(worktrees[0] / 'src'), str(first)])

                (worktrees[1] / 'requirements.lock').write_text('pytest==8.3.4\n')
                self.assertNotEqual(first, environment.prepare(worktrees[1]))
                self.assertEqual(install.call_count, 2)


if __name__ == '__main__':
    unittest.main()
