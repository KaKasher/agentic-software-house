"""Reviewer-owned Python tests. No benchmark inputs or scores enter this module."""
import ast
from pathlib import Path
import subprocess

from ..llm import LLMError, chat_json, chat_text
from ..orchestrator import ReviewFailure
from ..python_checks import run_python_check, snapshot
from .prompts import make_messages, with_persona


# Only the sandbox interprets model output. Use a named module so __main__ guards
# cannot bypass discovery, and fail closed if the suite is empty or exits early.
_RUNNER = '''
from pathlib import Path
import sys, types, unittest
sys.path.insert(0, str(Path.cwd()))
module = types.ModuleType("reviewer_suite")
module.__file__ = str(Path.cwd() / "reviewer_suite.py")
sys.modules[module.__name__] = module
exec(compile(SOURCE, module.__file__, "exec"), module.__dict__)
suite = unittest.defaultTestLoader.loadTestsFromModule(module)
if not suite.countTestCases():
    raise RuntimeError("Reviewer suite discovered no tests")
if Path("tests").is_dir():
    suite.addTests(unittest.TestLoader().discover("tests"))
result = unittest.TextTestRunner(verbosity=2).run(suite)
print("REVIEW_SUITE_COMPLETE", flush=True)
sys.exit(0 if result.wasSuccessful() and not result.skipped else 1)
'''


def _write_suite(backend, target):
    reviewer = backend.roster.final_reviewer
    instruction = (
        'Write exactly four short Python unittest methods for the public contract. '
        'Return a single Python module, no markdown or explanation. Stay under 90 lines. '
        'Use unittest.TestCase, test_ methods and concrete assertions. Cover normal behavior, '
        'boundary conditions and invalid input. Use only the standard library. Parse JSON via '
        'json.loads and CSV via csv.reader(io.StringIO(...)). Compare parsed values, never '
        'incidental quoting, key order or formatting. Assert only requirements stated in the brief. '
        'For a CLI use subprocess.run with sys.executable and a timeout. The project root is the '
        'current read-only directory. Use tempfile for all writes. Never assume internal filenames '
        'or functions beyond the public contract. No unittest.main(), mocks of the product or skips.'
    )
    messages = make_messages(with_persona(reviewer, instruction, backend.config.personas),
                             backend._brief + '\n\nReturn the test module now.')
    callbacks = dict(on_usage=backend.usage_cb('review_tests', reviewer.id),
                     on_trace=backend.trace_cb('review_tests', reviewer.id))
    for attempt in range(2):
        try:
            if attempt == 0:
                source = chat_text(backend.config.planner, messages, **callbacks).strip()
            else:
                schema = {'type': 'object', 'properties': {'source': {'type': 'string'}},
                          'required': ['source'], 'additionalProperties': False}
                reply = chat_json(backend.config.planner, messages, 'reviewer_suite', schema, **callbacks)
                if not isinstance(reply.get('source'), str):
                    raise ValueError('Missing Python source')
                source = reply['source'].strip()
            if source.startswith('```'):
                source = source.partition('\n')[2].removesuffix('```').strip()
            tree = ast.parse(source)
            if not any(isinstance(node, ast.FunctionDef) and node.name.startswith('test_')
                       for node in ast.walk(tree)):
                raise ValueError('Missing test_ methods')
            target.write_text(source + '\n', encoding='utf-8')
            return
        except (LLMError, SyntaxError, ValueError) as error:
            if attempt:
                raise ReviewFailure(f'Could not generate reviewer tests: {error}') from error
            messages[-1]['content'] += (
                f'\nPrevious attempt failed: {error}. Return JSON with the full module in the source field.'
            )


def run_reviewer_tests(backend, path: Path):
    workspace = backend.workspace
    reviewer = backend.roster.final_reviewer
    commit = workspace._git(path, 'rev-parse', 'HEAD').stdout.strip()
    workspace._git(path, 'update-ref', 'refs/bench/integrated', commit)
    backend.before_phase('review_tests')
    suite = workspace.output / 'reviewer_tests.py'
    runner = workspace.output / 'run_reviewer_tests.py'
    try:
        with backend.statuses.using(reviewer.id, 'reviewing'):
            if backend.config.reviewer_suite is not None:
                # Restore the original input on every round, even on a resumed run.
                suite.write_text(backend.config.reviewer_suite, encoding='utf-8')
            elif not suite.exists():
                _write_suite(backend, suite)
            source = suite.read_text(encoding='utf-8')
            runner.write_text('SOURCE = ' + repr(source) + '\n' + _RUNNER, encoding='utf-8')
            with snapshot(workspace.repo, commit) as tree:
                result = run_python_check(tree, runner, timeout=backend.config.check_timeout)
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        raise ReviewFailure(f'Could not execute reviewer tests: {error}') from error

    output = result['output']
    completed = output.rstrip().endswith('REVIEW_SUITE_COMPLETE')
    passed = completed and result['passed']
    backend.last_check = dict(command='reviewer_tests.py', returncode=0 if passed else 1,
                              output=output, commit=commit)
    if not passed:
        backend.last_check['reviewer_source'] = source[:6000]
    backend.events.record('check_finished', agent_id=reviewer.id, round_number=backend._round,
                          data=dict(passed=passed, returncode=backend.last_check['returncode'],
                                    output=output[-1000:], commit=commit))
    if not completed:
        raise ReviewFailure(f'Reviewer suite did not complete: {output[-800:]}')
    if not passed:
        # The reviewer checks its own expectations against the brief before assigning rework.
        backend.before_phase('review')
        return backend.review(backend._brief, path)
    ref = 'refs/bench/first-visible-pass'
    if not workspace._git(path, 'for-each-ref', '--format=%(objectname)', ref).stdout:
        workspace._git(path, 'update-ref', ref, commit, '')
    return []
