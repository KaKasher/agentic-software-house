import json
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest

from house.events import EventLog, normalize_usage
from house.roster import AgentProfile, Roster, load_roster, save_roster, validate_roster_data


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

    def test_validate_and_save_roster_roundtrip(self):
        with TemporaryDirectory() as root:
            roster_path = Path(root) / 'agents.json'
            validated = validate_roster_data({'profiles': _valid_profiles()})
            save_roster(validated, roster_path)
            self.assertEqual(len(load_roster(roster_path).profiles), 3)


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
                thread.join(timeout=5.0)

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


if __name__ == '__main__':
    unittest.main()
