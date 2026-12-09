from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest
from unittest.mock import patch

from house.compare import compare_runs, format_summary, main as compare_main, summarize_report
from tests.helpers import (
    chat_reply as _chat_reply,
    mock_json_server as mock_llm_server,
    text_reply as _text_reply,
    write_fake_node as _write_fake_node,
)

FAKE_NODE_COMPARE = dedent('''\
    import json
    import os
    from pathlib import Path
    import sys
    from urllib.request import Request, urlopen

    req = json.load(sys.stdin)
    with Path(os.environ['COMPARE_TEST_WORKER_LOG']).open('a', encoding='utf-8') as log:
        log.write(json.dumps(req) + '\\n')

    cwd = Path.cwd()
    has_persona = 'system_prompt' in req
    if has_persona and not req['feedback']:
        if req.get('office_url'):
            payload = json.dumps({
                'author': req['agent_id'],
                'to': 'marek-marucha',
                'kind': 'question',
                'text': 'Should answer be 42?',
                'task_id': req['task_id'],
            }).encode('utf-8')
            post = Request(
                f"{req['office_url']}/messages",
                data=payload,
                headers={'Content-Type': 'application/json'},
                method='POST',
            )
            with urlopen(post, timeout=5) as resp:
                json.loads(resp.read().decode('utf-8'))
        (cwd / 'app.py').write_text('ANSWER = 41\\n', encoding='utf-8')
    else:
        (cwd / 'app.py').write_text('ANSWER = 42\\n', encoding='utf-8')

    print(json.dumps({
        'type': 'result', 'success': True, 'turns': 1,
        'session_file': None, 'loop_redirects': 0, 'handoff': None,
        'usage': {'prompt_tokens': 25, 'completion_tokens': 5, 'total_tokens': 30},
    }), flush=True)
''')


class CompareUnitTests(unittest.TestCase):
    def test_summarize_report_peer_influence_rework_and_events_recovery(self):
        report = {
            'success': True,
            'status': 'accepted',
            'rounds': 2,
            'seconds': 4.5,
            'tasks': [{'id': 'a'}, {'id': 'b'}, {'id': 'c'}, {'id': 'd'}],
            'attempts': [
                {'task_id': 'a'}, {'task_id': 'b'}, {'task_id': 'c'}, {'task_id': 'd'},
                {'task_id': 'b'},  # b reattempted -> rework + peer_influenced
            ],
            'peer_comments': {
                'a': {'approved': False, 'comments': ['bug']},   # rejected in final review -> influenced
                'b': {'approved': False, 'comments': ['edge']},  # attempted twice -> influenced
                'c': {'approved': False, 'comments': ['nit']},   # ignored -> flagged only
                'd': {'approved': True, 'comments': ['ok']},
            },
            'review_history': [
                {'accepted': False, 'findings': [{'task_id': 'a', 'message': 'fix a'}]},
                {'accepted': True, 'findings': []},
            ],
            'office_messages': [{'id': 1}, {'id': 2}],
            'usage': {'total': {'prompt_tokens': 300, 'completion_tokens': 100, 'total_tokens': 400}},
        }
        summary = summarize_report(report)
        self.assertEqual(summary, {
            'accepted': True,
            'status': 'accepted',
            'rounds': 2,
            'tasks': 4,
            'attempts': 5,
            'rework_attempts': 1,
            'seconds': 4.5,
            'tokens': {'prompt_tokens': 300, 'completion_tokens': 100, 'total_tokens': 400},
            'office_messages': 2,
            'peer_flagged': 3,
            'peer_influenced': 2,
        })

        # Multi-round report where round-1 peer flag was overwritten by round-2 approval in peer_comments
        with TemporaryDirectory() as temp:
            events_path = Path(temp) / 'events.jsonl'
            events_path.write_text(
                json.dumps({'type': 'peer_reviewed', 'task_id': 'x', 'data': {'approved': False}}) + '\n'
                + json.dumps({'type': 'peer_reviewed', 'task_id': 'x', 'data': {'approved': True}}) + '\n',
                encoding='utf-8',
            )
            recovered = summarize_report({
                'success': True, 'status': 'accepted', 'rounds': 2, 'seconds': 1.2,
                'tasks': [{'id': 'x'}],
                'attempts': [{'task_id': 'x'}, {'task_id': 'x'}],
                'peer_comments': {'x': {'approved': True, 'comments': ['fixed']}},
                'review_history': [{'accepted': True, 'findings': []}],
                'office_messages': [],
                'events_file': str(events_path),
                'usage': {'total': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15}},
            })
            self.assertEqual(recovered['peer_flagged'], 1)
            self.assertEqual(recovered['peer_influenced'], 1)
            self.assertEqual(recovered['rework_attempts'], 1)

    def test_compare_runs_and_format_summary(self):
        pair_1 = {
            'name': 'alpha',
            'with_personas': {
                'accepted': True, 'status': 'accepted', 'rounds': 1, 'tasks': 2, 'attempts': 2,
                'rework_attempts': 0, 'seconds': 2.0,
                'tokens': {'prompt_tokens': 100, 'completion_tokens': 50, 'total_tokens': 150},
                'office_messages': 2, 'peer_flagged': 1, 'peer_influenced': 1,
            },
            'without_personas': {
                'accepted': False, 'status': 'round_limit', 'rounds': 2, 'tasks': 2, 'attempts': 4,
                'rework_attempts': 2, 'seconds': 3.0,
                'tokens': {'prompt_tokens': 200, 'completion_tokens': 60, 'total_tokens': 260},
                'office_messages': 0, 'peer_flagged': 1, 'peer_influenced': 0,
            },
        }
        pair_2 = {
            'name': 'beta',
            'with_personas': {
                'accepted': True, 'status': 'accepted', 'rounds': 2, 'tasks': 1, 'attempts': 2,
                'rework_attempts': 1, 'seconds': 4.0,
                'tokens': {'prompt_tokens': 150, 'completion_tokens': 50, 'total_tokens': 200},
                'office_messages': 0, 'peer_flagged': 0, 'peer_influenced': 0,
            },
            'without_personas': {
                'accepted': True, 'status': 'accepted', 'rounds': 1, 'tasks': 1, 'attempts': 1,
                'rework_attempts': 0, 'seconds': 1.0,
                'tokens': {'prompt_tokens': 90, 'completion_tokens': 30, 'total_tokens': 120},
                'office_messages': 0, 'peer_flagged': 0, 'peer_influenced': 0,
            },
        }
        comp = compare_runs([pair_1, pair_2])
        self.assertEqual(comp['with_personas'], {
            'runs': 2, 'accepted': 2, 'acceptance_rate': 1.0, 'avg_seconds': 3.0,
            'total_tokens': 350, 'total_rework_attempts': 1, 'total_office_messages': 2,
            'peer_flagged': 1, 'peer_influenced': 1,
        })
        self.assertEqual(comp['without_personas'], {
            'runs': 2, 'accepted': 1, 'acceptance_rate': 0.5, 'avg_seconds': 2.0,
            'total_tokens': 380, 'total_rework_attempts': 2, 'total_office_messages': 0,
            'peer_flagged': 1, 'peer_influenced': 0,
        })
        self.assertEqual([p['name'] for p in comp['pairs']], ['alpha', 'beta'])

        table = format_summary(comp)
        for snippet in ('With Personas', 'Without Personas', '2 (100%)', '1 (50%)',
                        '350', '380', 'alpha', 'beta'):
            self.assertIn(snippet, table)


class CompareEndToEndTests(unittest.TestCase):
    def test_compare_main_e2e_paired_personas_and_metrics(self):
        planner_reqs, worker_reqs = [], []

        def planner_handler(req):
            planner_reqs.append(req)
            if req['schema'] == 'project_plan':
                return 200, _chat_reply(
                    {
                        'tasks': [{
                            'id': 'app', 'description': 'Write ANSWER = 42 in app.py',
                            'depends_on': [], 'context_k': 32, 'owner': 'zaneta-zaba',
                        }],
                        'acceptance_criteria': ['ANSWER is 42'],
                    },
                    usage={'prompt_tokens': 50, 'completion_tokens': 10, 'total_tokens': 60},
                )
            if req['schema'] == 'final_review':
                diff = req['body']['messages'][-1]['content']
                if 'ANSWER = 41' in diff:
                    return 200, _chat_reply(
                        {'accepted': False, 'findings': [{'task_id': 'app', 'message': 'ANSWER must be 42'}]},
                        usage={'prompt_tokens': 40, 'completion_tokens': 10, 'total_tokens': 50},
                    )
                return 200, _chat_reply(
                    {'accepted': True, 'findings': []},
                    usage={'prompt_tokens': 40, 'completion_tokens': 10, 'total_tokens': 50},
                )
            return 400, {'error': f"unexpected planner schema {req['schema']}"}

        def worker_handler(req):
            worker_reqs.append(req)
            if req['schema'] == 'peer_review':
                prompt = req['body']['messages'][-1]['content']
                if '+ANSWER = 41' in prompt:
                    return 200, _chat_reply(
                        {'approved': False, 'comments': ['Expected 42, got 41']},
                        usage={'prompt_tokens': 20, 'completion_tokens': 5, 'total_tokens': 25},
                    )
                return 200, _chat_reply(
                    {'approved': True, 'comments': ['Looks good']},
                    usage={'prompt_tokens': 20, 'completion_tokens': 5, 'total_tokens': 25},
                )
            if req['schema'] == 'peer_debate_decision':
                return 200, _chat_reply(
                    {'reply': 'Please update ANSWER to 42.', 'resolved': False, 'finding': 'Expected 42, got 41'},
                    usage={'prompt_tokens': 15, 'completion_tokens': 5, 'total_tokens': 20},
                )
            if req['schema'] is None:
                return 200, _text_reply(
                    'Yes, set ANSWER to 42.',
                    usage={'prompt_tokens': 15, 'completion_tokens': 5, 'total_tokens': 20},
                )
            return 400, {'error': f"unexpected worker schema {req['schema']}"}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, _), \
                mock_llm_server(worker_handler) as (worker_url, _):
            root = Path(temp)
            _write_fake_node(root, FAKE_NODE_COMPARE)
            brief_file = root / 'answer.md'
            brief_file.write_text('Write ANSWER = 42 in app.py.\n', encoding='utf-8')
            worker_log = root / 'workers.ndjson'
            output = root / 'compare-out'

            stdout = io.StringIO()
            env_patch = {
                'PATH': str(root) + os.pathsep + os.environ['PATH'],
                'COMPARE_TEST_WORKER_LOG': str(worker_log),
            }
            with patch.dict(os.environ, env_patch), redirect_stdout(stdout):
                rc = compare_main([
                    '--brief', str(brief_file),
                    '--planner-url', planner_url, '--planner-model', 'mock-inkling',
                    '--pi-url', worker_url, '--pi-model', 'mock-nanbeige',
                    '--rounds', '3', '--out', str(output),
                ])

            self.assertEqual(rc, 0)
            self.assertIn('With Personas', stdout.getvalue())
            self.assertIn('Without Personas', stdout.getvalue())

            # Both arms wrote report.json and events.jsonl
            with_dir, without_dir = output / 'with-personas', output / 'without-personas'
            for arm_dir, expected_personas in ((with_dir, True), (without_dir, False)):
                self.assertTrue((arm_dir / 'report.json').is_file())
                self.assertTrue((arm_dir / 'events.jsonl').is_file())
                arm_report = json.loads((arm_dir / 'report.json').read_text(encoding='utf-8'))
                self.assertEqual(arm_report['personas'], expected_personas)

            # Verify persona prompts present in with-personas and absent in without-personas
            plan_calls = [r['body']['messages'][0]['content'] for r in planner_reqs if r['schema'] == 'project_plan']
            self.assertEqual(len(plan_calls), 2)
            self.assertIn('Ewa Borsuk', plan_calls[0])
            self.assertNotIn('Ewa Borsuk', plan_calls[1])

            review_calls = [r['body']['messages'][0]['content'] for r in planner_reqs if r['schema'] == 'final_review']
            self.assertEqual(len(review_calls), 3)  # 2 rounds for with-personas + 1 round for without-personas
            self.assertIn('Tomek Wróbel', review_calls[0])
            self.assertIn('Tomek Wróbel', review_calls[1])
            self.assertNotIn('Tomek Wróbel', review_calls[2])

            peer_calls = [r['body']['messages'][0]['content'] for r in worker_reqs if r['schema'] == 'peer_review']
            self.assertEqual(len(peer_calls), 3)
            self.assertIn('Marek Marucha', peer_calls[0])
            self.assertNotIn('Marek Marucha', peer_calls[2])

            worker_calls = [json.loads(line) for line in worker_log.read_text(encoding='utf-8').splitlines()]
            self.assertEqual(len(worker_calls), 3)  # 2 attempts with-personas + 1 without-personas
            self.assertIn('Żaneta Żaba', worker_calls[0]['system_prompt'])
            self.assertIn('Żaneta Żaba', worker_calls[1]['system_prompt'])
            self.assertNotIn('system_prompt', worker_calls[2])

            # Verify exact paired metrics in comparison.json
            # with-personas tokens: plan(60) + work(30*2) + office(20) + peer(25*2) + debate(20+20) + review(50*2) = 330
            # without-personas tokens: plan(60) + work(30) + peer(25) + review(50) = 165
            comparison = json.loads((output / 'comparison.json').read_text(encoding='utf-8'))
            self.assertEqual(comparison['with_personas']['runs'], 1)
            self.assertEqual(comparison['with_personas']['accepted'], 1)
            self.assertEqual(comparison['with_personas']['acceptance_rate'], 1.0)
            self.assertEqual(comparison['with_personas']['total_tokens'], 330)
            self.assertEqual(comparison['with_personas']['total_rework_attempts'], 1)
            self.assertEqual(comparison['with_personas']['total_office_messages'], 5)
            self.assertEqual(comparison['with_personas']['peer_flagged'], 1)
            self.assertEqual(comparison['with_personas']['peer_influenced'], 1)

            self.assertEqual(comparison['without_personas']['runs'], 1)
            self.assertEqual(comparison['without_personas']['accepted'], 1)
            self.assertEqual(comparison['without_personas']['acceptance_rate'], 1.0)
            self.assertEqual(comparison['without_personas']['total_tokens'], 165)
            self.assertEqual(comparison['without_personas']['total_rework_attempts'], 0)
            self.assertEqual(comparison['without_personas']['total_office_messages'], 0)
            self.assertEqual(comparison['without_personas']['peer_flagged'], 0)
            self.assertEqual(comparison['without_personas']['peer_influenced'], 0)
            self.assertEqual(comparison['pairs'][0]['name'], 'answer')

    def test_compare_main_forwards_exec_debate_and_escalate_flags(self):
        with TemporaryDirectory() as temp:
            out = Path(temp) / 'cmp'
            with patch('house.compare.run_pair') as mock_run_pair, \
                    patch('house.compare.format_summary', return_value='ok'), \
                    redirect_stdout(io.StringIO()):
                mock_run_pair.return_value = {
                    'name': 'b',
                    'with_personas': {
                        'accepted': True, 'status': 'accepted', 'rounds': 1, 'tasks': 1,
                        'attempts': 1, 'rework_attempts': 0, 'seconds': 0.1,
                        'tokens': {'prompt_tokens': 1, 'completion_tokens': 1, 'total_tokens': 2},
                        'office_messages': 0, 'peer_flagged': 0, 'peer_influenced': 0,
                    },
                    'without_personas': {
                        'accepted': True, 'status': 'accepted', 'rounds': 1, 'tasks': 1,
                        'attempts': 1, 'rework_attempts': 0, 'seconds': 0.1,
                        'tokens': {'prompt_tokens': 1, 'completion_tokens': 1, 'total_tokens': 2},
                        'office_messages': 0, 'peer_flagged': 0, 'peer_influenced': 0,
                    },
                }
                rc = compare_main([
                    '--brief', 'Build thing',
                    '--no-worker-exec', '--no-peer-debate', '--escalate-with-planner',
                    '--out', str(out),
                ])
            self.assertEqual(rc, 0)
            base_cfg = mock_run_pair.call_args.args[4]
            self.assertFalse(base_cfg.allow_exec)
            self.assertFalse(base_cfg.peer_debate)
            self.assertTrue(base_cfg.escalate_with_planner)


if __name__ == '__main__':
    unittest.main()
