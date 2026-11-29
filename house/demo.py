from pathlib import Path
import subprocess
import sys

from .orchestrator import Finding, Task


EXAMPLE = Path(__file__).resolve().parents[1] / 'examples' / 'checkout'
BRIEF = 'Build a tiny checkout that adds a fee to nonempty orders and formats a receipt.'

PRICING = '''def total(prices):
    return sum(prices) + (25 if prices else 0)
'''
DISPLAY = '''def money(cents):
    dollars, remainder = divmod(cents, 100)
    return f'${dollars}.{remainder:02d}'
'''
RECEIPT = '''from display import money
from pricing import total


def receipt(prices):
    return f'Total: {money(total(prices))}'
'''


class CheckoutDemo:
    def __init__(self, rework=False):
        self.rework = rework

    def plan(self, brief):
        return [
            Task('pricing', 'Implement total(prices) in pricing.py. Sum the prices in cents and add '
                 '25 cents for a nonempty order. An empty order returns 0.'),
            Task('display', 'Implement money(cents) in display.py. Format the amount in dollars with '
                 'a leading dollar sign and two decimal places. For example, 375 returns "$3.75" and 0 returns "$0.00".'),
            Task('receipt', 'Implement receipt(prices) in receipt.py. Use "from pricing import total" '
                 'and "from display import money". Return the text "Total: " followed by money(total(prices)).',
                 ('pricing', 'display')),
        ]

    def work(self, task, path, feedback):
        code = {'pricing': PRICING, 'display': DISPLAY, 'receipt': RECEIPT}[task.id]
        if task.id == 'pricing' and self.rework and not feedback:
            code = code.replace('(25 if prices else 0)', '25')
        (path / f'{task.id}.py').write_text(code, encoding='utf-8')

    def check(self, path):
        checks = subprocess.run(
            [sys.executable, '-I', '-B', str(EXAMPLE / 'acceptance.py'), str(path), '-v'],
            capture_output=True, text=True, check=False,
        )
        if checks.returncode == 0:
            return []
        for test, owner in (
            ('test_pricing', 'pricing'), ('test_display', 'display'), ('test_receipt', 'receipt')
        ):
            if f'FAIL: {test}' in checks.stderr or f'ERROR: {test}' in checks.stderr:
                return [Finding(owner, checks.stderr.strip())]
        return [Finding('receipt', checks.stderr.strip() or 'Acceptance tests failed.')]

    def review(self, brief, path):
        expected = 'from pricing import total'
        if expected not in (path / 'receipt.py').read_text(encoding='utf-8'):
            return [Finding('receipt', 'Use the shared pricing function.')]
        return []
