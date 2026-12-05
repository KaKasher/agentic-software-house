from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest

from house.events import EventLog, normalize_usage
from house.llm import Endpoint, LLMError, chat_json, chat_text
from house.roster import AgentProfile, Roster, load_roster


@contextmanager
def mock_server(responder):
    captured = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get('Content-Length', 0))
            body = self.rfile.read(length)
            captured.append({
                'path': self.path,
                'body': json.loads(body.decode('utf-8')),
            })
            status, payload = responder(captured[-1])
            raw = payload if isinstance(payload, bytes) else json.dumps(payload).encode('utf-8')
            try:
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except OSError:
                pass

        def log_message(self, format, *args):
            pass

    server = HTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        host, port = server.server_address
        yield f'http://{host}:{port}', captured
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _valid_profiles():
    return [
        {
            'id': 'w1',
            'name': 'Worker One',
            'role': 'worker',
            'model': 'm-worker',
            'specialties': ['backend'],
            'persona_prompt': ['Fast.', 'Careful.'],
        },
        {
            'id': 'lead',
            'name': 'Lead One',
            'role': 'team_lead',
            'model': 'm-lead',
            'specialties': ['planning'],
            'persona_prompt': ['Organize work.'],
        },
        {
            'id': 'rev',
            'name': 'Reviewer One',
            'role': 'final_reviewer',
            'model': 'm-rev',
            'specialties': ['review'],
            'persona_prompt': ['Check evidence.'],
        },
    ]


class RosterTests(unittest.TestCase):
    def test_load_default_roster(self):
        roster = load_roster()
        expected_ids = (
            'michal-taczka',
            'jan-pieprzyca',
            'zaneta-zaba',
            'marek-marucha',
            'ewa-borsuk',
            'tomek-wrobel',
        )
        self.assertEqual(roster.ids(), expected_ids)
        self.assertEqual(len(roster.workers), 4)
        self.assertEqual([w.id for w in roster.workers], list(expected_ids[:4]))
        self.assertEqual(roster.team_lead.id, 'ewa-borsuk')
        self.assertEqual(roster.team_lead.name, 'Ewa Borsuk')
        self.assertEqual(roster.final_reviewer.id, 'tomek-wrobel')
        self.assertEqual(roster.final_reviewer.name, 'Tomek Wróbel')

        zaneta = roster.get('zaneta-zaba')
        self.assertEqual(zaneta.name, 'Żaneta Żaba')
        self.assertTrue(zaneta.prompt_text().startswith('You are Żaneta Żaba'))
        self.assertEqual(zaneta.prompt_text(enabled=False), '')
        with self.assertRaises(KeyError):
            roster.get('missing-agent')

        worker_lines = roster.summary_lines(role='worker').splitlines()
        self.assertEqual(len(worker_lines), 4)
        self.assertIn('- michal-taczka (Michał Taczka): application code, HTTP APIs, integration', worker_lines)
        self.assertEqual(len(roster.summary_lines().splitlines()), 6)

        serialized = roster.to_dict()
        self.assertEqual(len(serialized), 6)
        self.assertEqual(serialized[0]['id'], 'michal-taczka')
        self.assertIsInstance(json.dumps(serialized), str)

    def test_pick_worker_and_peer_reviewer(self):
        roster = load_roster()
        self.assertEqual(roster.pick_worker('zaneta-zaba', index=0).id, 'zaneta-zaba')
        self.assertEqual(roster.pick_worker('ewa-borsuk', index=1).id, 'jan-pieprzyca')
        self.assertEqual(roster.pick_worker('nonexistent', index=5).id, 'jan-pieprzyca')
        self.assertEqual(roster.pick_worker(None, index=2).id, 'zaneta-zaba')

        # Prefer valid non-owner worker from related_owners
        self.assertEqual(
            roster.pick_peer_reviewer('michal-taczka', ['michal-taczka', 'ewa-borsuk', 'marek-marucha']).id,
            'marek-marucha',
        )
        self.assertEqual(
            roster.pick_peer_reviewer('michal-taczka', ['zaneta-zaba', 'marek-marucha']).id,
            'zaneta-zaba',
        )
        # Fallback to next worker in roster, wrapping around
        self.assertEqual(roster.pick_peer_reviewer('michal-taczka').id, 'jan-pieprzyca')
        self.assertEqual(roster.pick_peer_reviewer('marek-marucha').id, 'michal-taczka')
        self.assertEqual(roster.pick_peer_reviewer(None).id, 'michal-taczka')

        # Single-worker roster returns the sole worker
        single = Roster([
            AgentProfile('solo', 'Solo', 'worker', 'm'),
            AgentProfile('lead', 'Lead', 'team_lead', 'm'),
            AgentProfile('rev', 'Rev', 'final_reviewer', 'm'),
        ])
        self.assertEqual(single.pick_peer_reviewer('solo').id, 'solo')

    def test_invalid_roster_json_cases(self):
        cases = {
            'missing_worker': {'profiles': [p for p in _valid_profiles() if p['role'] != 'worker']},
            'missing_lead': {'profiles': [p for p in _valid_profiles() if p['role'] != 'team_lead']},
            'missing_reviewer': {'profiles': [p for p in _valid_profiles() if p['role'] != 'final_reviewer']},
            'duplicate_id': {'profiles': _valid_profiles() + [{**_valid_profiles()[0], 'name': 'Dup'}]},
            'bad_role': {'profiles': _valid_profiles() + [{
                'id': 'x', 'name': 'X', 'role': 'intern', 'model': 'm',
                'specialties': [], 'persona_prompt': [],
            }]},
            'empty_model': {'profiles': [{**_valid_profiles()[0], 'model': '   '}] + _valid_profiles()[1:]},
            'bad_root': {'items': _valid_profiles()},
            'bad_specialties': {'profiles': [{**_valid_profiles()[0], 'specialties': 'backend'}] + _valid_profiles()[1:]},
        }
        with TemporaryDirectory() as root:
            for name, payload in cases.items():
                with self.subTest(case=name):
                    path = Path(root) / f'{name}.json'
                    path.write_text(json.dumps(payload), encoding='utf-8')
                    with self.assertRaises(ValueError):
                        load_roster(path)


class EventLogTests(unittest.TestCase):
    def test_record_writes_jsonl_and_omits_none_fields(self):
        with TemporaryDirectory() as root:
            log_path = Path(root) / 'logs' / 'events.jsonl'
            log = EventLog(log_path)

            first = log.record('run_start')
            second = log.record(
                'handoff',
                agent_id='michal-taczka',
                audience=('ewa-borsuk', 'zaneta-zaba'),
                task_id='task-1',
                round_number=2,
                data={'summary': 'Gotowe dla Żanety'},
            )

            self.assertEqual(first['seq'], 1)
            self.assertEqual(first['type'], 'run_start')
            self.assertIsInstance(first['seconds'], float)
            for optional in ('agent_id', 'audience', 'task_id', 'round', 'data'):
                self.assertNotIn(optional, first)

            self.assertEqual(second['seq'], 2)
            self.assertEqual(second['agent_id'], 'michal-taczka')
            self.assertEqual(second['audience'], ['ewa-borsuk', 'zaneta-zaba'])
            self.assertEqual(second['task_id'], 'task-1')
            self.assertEqual(second['round'], 2)
            self.assertEqual(second['data'], {'summary': 'Gotowe dla Żanety'})

            lines = log_path.read_text(encoding='utf-8').splitlines()
            self.assertEqual(len(lines), 2)
            self.assertEqual([json.loads(line) for line in lines], log.events)

    def test_concurrent_recording_is_thread_safe_and_monotonic(self):
        with TemporaryDirectory() as root:
            log_path = Path(root) / 'concurrent.jsonl'
            log = EventLog(log_path)
            barrier = threading.Barrier(8)

            def worker(idx):
                barrier.wait()
                for step in range(25):
                    log.record('tick', agent_id=f'w-{idx}', data={'step': step})

            threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()

            expected_seqs = list(range(1, 201))
            self.assertEqual([event['seq'] for event in log.events], expected_seqs)
            disk_events = [json.loads(line) for line in log_path.read_text(encoding='utf-8').splitlines()]
            self.assertEqual([event['seq'] for event in disk_events], expected_seqs)

    def test_normalize_usage_openai_pi_and_edge_cases(self):
        self.assertEqual(
            normalize_usage({'prompt_tokens': 120, 'completion_tokens': 45, 'total_tokens': 165}),
            {'prompt_tokens': 120, 'completion_tokens': 45, 'total_tokens': 165},
        )
        self.assertEqual(
            normalize_usage({'prompt_tokens': 100, 'completion_tokens': 25, 'total_tokens': 0}),
            {'prompt_tokens': 100, 'completion_tokens': 25, 'total_tokens': 125},
        )
        self.assertEqual(
            normalize_usage({'input': 80, 'output': 20, 'cacheRead': 10, 'totalTokens': 110}),
            {'prompt_tokens': 80, 'completion_tokens': 20, 'total_tokens': 110},
        )
        self.assertEqual(
            normalize_usage({'input': 50, 'output': 15, 'total': 65}),
            {'prompt_tokens': 50, 'completion_tokens': 15, 'total_tokens': 65},
        )
        self.assertEqual(
            normalize_usage({'input': 50, 'output': 15}),
            {'prompt_tokens': 50, 'completion_tokens': 15, 'total_tokens': 65},
        )
        self.assertEqual(
            normalize_usage(None),
            {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0},
        )
        self.assertEqual(
            normalize_usage({'prompt_tokens': True, 'completion_tokens': -5, 'total_tokens': '99'}),
            {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0},
        )

    def test_usage_summary_by_total_phase_and_agent(self):
        log = EventLog()
        log.record_usage({'prompt_tokens': 100, 'completion_tokens': 40, 'total_tokens': 140},
                         phase='plan', agent_id='ewa-borsuk')
        log.record_usage({'input': 200, 'output': 50, 'totalTokens': 250},
                         phase='work', agent_id='michal-taczka')
        log.record_usage({'input': 100, 'output': 30},
                         phase='work', agent_id='michal-taczka')
        log.record_usage({'prompt_tokens': 60, 'completion_tokens': 20},
                         phase='review')

        summary = log.usage_summary()
        self.assertEqual(summary['total'], {
            'prompt_tokens': 460, 'completion_tokens': 140, 'total_tokens': 600,
        })
        self.assertEqual(summary['by_phase']['plan'], {
            'prompt_tokens': 100, 'completion_tokens': 40, 'total_tokens': 140,
        })
        self.assertEqual(summary['by_phase']['work'], {
            'prompt_tokens': 300, 'completion_tokens': 80, 'total_tokens': 380,
        })
        self.assertEqual(summary['by_phase']['review'], {
            'prompt_tokens': 60, 'completion_tokens': 20, 'total_tokens': 80,
        })
        self.assertEqual(summary['by_agent'], {
            'ewa-borsuk': {'prompt_tokens': 100, 'completion_tokens': 40, 'total_tokens': 140},
            'michal-taczka': {'prompt_tokens': 300, 'completion_tokens': 80, 'total_tokens': 380},
        })

        # Returned summary is isolated from internal state
        summary['total']['total_tokens'] = 0
        self.assertEqual(log.usage_summary()['total']['total_tokens'], 600)


class LLMUsageAndChatTextTests(unittest.TestCase):
    def test_chat_json_captures_usage(self):
        usages = []
        schema = {'type': 'object', 'properties': {'ok': {'type': 'boolean'}}, 'required': ['ok']}

        def responder(_req):
            return 200, {
                'choices': [{'finish_reason': 'stop', 'message': {'role': 'assistant', 'content': '{"ok": true}'}}],
                'usage': {'prompt_tokens': 40, 'completion_tokens': 12, 'total_tokens': 52},
            }

        with mock_server(responder) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='local-model', timeout=5.0)
            result = chat_json(endpoint, [{'role': 'user', 'content': 'hi'}], 'ok_schema', schema,
                               on_usage=usages.append)

        self.assertEqual(result, {'ok': True})
        self.assertEqual(usages, [{'prompt_tokens': 40, 'completion_tokens': 12, 'total_tokens': 52}])

    def test_chat_text_request_shape_max_tokens_and_usage(self):
        usages, traces = [], []

        def responder(_req):
            return 200, {
                'choices': [{'finish_reason': 'stop', 'message': {
                    'role': 'assistant',
                    'reasoning_content': 'Everything passes.',
                    'content': '  Ready to ship. \n',
                }}],
                'usage': {'prompt_tokens': 30, 'completion_tokens': 8, 'total_tokens': 38},
            }

        with mock_server(responder) as (base_url, captured):
            endpoint = Endpoint(base_url=base_url, model='local-model', max_tokens=512, timeout=5.0)
            text = chat_text(endpoint, [{'role': 'user', 'content': 'status?'}],
                             temperature=0.4, max_tokens=96, on_usage=usages.append,
                             on_trace=traces.append)
            default_max = chat_text(endpoint, [{'role': 'user', 'content': 'again?'}])

        self.assertEqual(text, 'Ready to ship.')
        self.assertEqual(default_max, 'Ready to ship.')
        self.assertEqual(usages, [{'prompt_tokens': 30, 'completion_tokens': 8, 'total_tokens': 38}])
        self.assertEqual(len(traces), 1)
        self.assertEqual(traces[0]['reasoning'], 'Everything passes.')
        self.assertEqual(traces[0]['content'], 'Ready to ship.')
        self.assertEqual(traces[0]['finish_reason'], 'stop')
        self.assertEqual(captured[0]['path'], '/v1/chat/completions')
        self.assertNotIn('response_format', captured[0]['body'])
        self.assertEqual(captured[0]['body']['max_tokens'], 96)
        self.assertEqual(captured[0]['body']['temperature'], 0.4)
        self.assertEqual(captured[1]['body']['max_tokens'], 512)

    def test_chat_text_errors_and_ignores_non_dict_usage(self):
        usages = []
        payload = {
            'choices': [{'finish_reason': 'length', 'message': {'role': 'assistant', 'content': '   '}}],
            'usage': 'invalid',
        }
        err_traces = []
        with mock_server(lambda _req: (200, payload)) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='m', timeout=5.0)
            with self.assertRaises(LLMError):
                chat_text(endpoint, [{'role': 'user', 'content': 'hi'}],
                          on_usage=usages.append, on_trace=err_traces.append)
        self.assertEqual(usages, [])
        self.assertEqual(err_traces[0]['finish_reason'], 'length')
        self.assertIn('Empty model content', err_traces[0]['error'])

        with mock_server(lambda _req: (502, b'bad gateway')) as (base_url, _):
            endpoint = Endpoint(base_url=base_url, model='m', timeout=5.0)
            with self.assertRaises(LLMError) as ctx:
                chat_text(endpoint, [{'role': 'user', 'content': 'hi'}])
        self.assertIn('502', str(ctx.exception))


if __name__ == '__main__':
    unittest.main()
