from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from house.memory import (
    DEFAULT_MEMORY_PATH,
    JournalEvent,
    MemoryJournal,
    Recollection,
    Relationship,
    main,
)


def _snapshot(journal: MemoryJournal) -> dict:
    return {
        'events': dict(journal.events),
        'recollections': {k: list(v) for k, v in journal.recollections.items()},
        'relationships': {
            k: (
                rel.technical_score,
                rel.comfort_score,
                set(rel.evidence_events),
                set(rel.evidence_runs),
                list(rel.recollections),
                list(rel.patterns),
            )
            for k, rel in journal.relationships.items()
        },
        'observed': {obs: [e.id for e in journal.observed_events(obs)] for obs in sorted(journal.observers())},
        'unprocessed': {obs: [e.id for e in journal.unprocessed_events(obs)] for obs in sorted(journal.observers())},
    }


class MemoryJournalTests(unittest.TestCase):
    def test_single_journal_append_rebuild_and_partial_replay(self):
        self.assertEqual(DEFAULT_MEMORY_PATH, Path('runs/memory.jsonl'))
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'memory.jsonl'
            journal = MemoryJournal(path)
            self.assertFalse(path.exists())
            self.assertEqual(journal.events, {})

            ev1 = journal.record_event(
                run_id='run-1', project='booking', event_type='message_sent',
                audience=('alice', 'bob'), author='bob', task_id='T1', commit='abc123',
                evidence={'tests': 'pass'}, data={'to': 'alice', 'kind': 'question', 'text': 'Check timezone?'},
            )
            self.assertIsInstance(ev1, JournalEvent)
            self.assertEqual(ev1.id, 1)
            self.assertEqual(ev1.audience, ('alice', 'bob'))

            obs1 = journal.observe('alice', [ev1.id], run_id='run-1', project='booking')
            self.assertEqual(obs1, [1])
            rec1 = journal.apply_updates('alice', [{
                'event_ids': [ev1.id], 'coworker': 'bob', 'status': 'open',
                'summary': 'Bob asked about timezone handling in booking',
                'technical_delta': 1, 'comfort_delta': 1,
            }], run_id='run-1', project='booking')
            self.assertEqual(len(rec1), 1)
            self.assertIsInstance(rec1[0], Recollection)
            self.assertEqual(rec1[0].status, 'open')
            before_resolve_id = rec1[0].id

            ev2 = journal.record_event(
                run_id='run-1', project='booking', event_type='message_sent',
                audience=('alice', 'bob'), author='bob', task_id='T1',
                data={'to': 'alice', 'kind': 'handoff', 'text': 'Timezone confirmed UTC'},
            )
            journal.observe('alice', [ev2.id], run_id='run-1', project='booking')
            rec2 = journal.apply_updates('alice', [{
                'event_ids': [ev2.id], 'coworker': 'bob', 'kind': 'pattern', 'status': 'resolved',
                'summary': 'Bob clarifies timezone assumptions early',
                'technical_delta': 1, 'comfort_delta': 0,
            }], run_id='run-1', project='booking')
            self.assertEqual(rec2[0].kind, 'pattern')
            self.assertEqual(rec2[0].status, 'resolved')

            # Earlier open recollection for (alice, booking, bob) is now resolved both in recollections & relationship.
            self.assertEqual([r.status for r in journal.recollections['alice']], ['resolved', 'resolved'])
            rel = journal.relationships[('alice', 'bob')]
            self.assertIsInstance(rel, Relationship)
            self.assertEqual(rel.recollections[0].status, 'resolved')
            self.assertEqual(rel.patterns[0].id, rec2[0].id)

            # Verify no company_id exists in the single JSONL file.
            raw_lines = [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line.strip()]
            self.assertTrue(all('company_id' not in line for line in raw_lines))
            self.assertEqual([line['id'] for line in raw_lines], list(range(1, len(raw_lines) + 1)))

            live_state = _snapshot(journal)

            # Reloading into a new MemoryJournal reproduces identical state.
            reloaded = MemoryJournal(path)
            self.assertEqual(_snapshot(reloaded), live_state)

            # Partial replay_until stops before resolution record: rec1 is still open, ev2/rec2 absent.
            reloaded.rebuild(replay_until=before_resolve_id)
            self.assertEqual(list(reloaded.events), [ev1.id])
            self.assertEqual(len(reloaded.recollections['alice']), 1)
            self.assertEqual(reloaded.recollections['alice'][0].status, 'open')
            self.assertEqual(reloaded.relationships[('alice', 'bob')].technical_score, 1)
            self.assertEqual(reloaded.relationships[('alice', 'bob')].patterns, [])
            self.assertEqual(reloaded.relationships[('alice', 'bob')].recollections[0].status, 'open')

            # Replay until 0 leaves clean empty state; full rebuild restores everything.
            reloaded.rebuild(replay_until=0)
            self.assertEqual(reloaded.events, {})
            self.assertEqual(reloaded.recollections, {})
            reloaded.rebuild()
            self.assertEqual(_snapshot(reloaded), live_state)

    def test_audience_and_privacy_isolation(self):
        with TemporaryDirectory() as tmp:
            journal = MemoryJournal(Path(tmp) / 'memory.jsonl')
            pub = journal.record_event(
                run_id='run-1', project='checkout', event_type='message_sent',
                audience=('alice', 'bob', 'carol'), author='alice',
                data={'to': 'team', 'kind': 'chat', 'text': 'Public standup at 10'},
            )
            priv = journal.record_event(
                run_id='run-1', project='checkout', event_type='message_sent',
                audience=('alice', 'bob'), author='alice',
                data={'to': 'bob', 'kind': 'question', 'text': 'Secret zebra voucher bug details'},
            )

            # Carol cannot observe private A/B event; batch failure is atomic (pub is not recorded either).
            with self.assertRaises(ValueError):
                journal.observe('carol', [pub.id, priv.id], run_id='run-1', project='checkout')
            self.assertEqual(journal.observed_events('carol'), [])

            # Missing or non-event IDs raise ValueError.
            journal.observe('bob', [pub.id, priv.id], run_id='run-1', project='checkout')
            with self.assertRaises(ValueError):
                journal.observe('carol', [999], run_id='run-1', project='checkout')
            with self.assertRaises(ValueError):
                journal.observe('bob', [3], run_id='run-1', project='checkout')  # ID 3 is an observation record

            # Bob records a private recollection citing the private message.
            journal.apply_updates('bob', [{
                'event_ids': [priv.id], 'coworker': 'alice', 'status': 'open',
                'summary': 'Investigate secret zebra voucher bug with Alice',
            }], run_id='run-1', project='checkout')

            # Carol observes only the public event; apply_updates silently drops unobserved private event ID.
            journal.observe('carol', [pub.id], run_id='run-1', project='checkout')
            skipped = journal.apply_updates('carol', [{
                'event_ids': [priv.id], 'coworker': 'alice', 'summary': 'Leaked private note',
            }], run_id='run-1', project='checkout')
            self.assertEqual(skipped, [])

            mixed = journal.apply_updates('carol', [
                'not-a-dict',
                {'event_ids': [pub.id, priv.id, True, 'bad'], 'coworker': 'alice', 'summary': 'Saw standup notice'},
                {'event_ids': [pub.id], 'summary': '   '},
            ], run_id='run-1', project='checkout')
            self.assertEqual(len(mixed), 1)
            self.assertEqual(mixed[0].event_ids, (pub.id,))

            # Invalid observer still raises ValueError.
            with self.assertRaises(ValueError):
                journal.apply_updates('   ', [], run_id='run-1', project='checkout')

            # Carol's context NEVER leaks A/B's private message or Bob's private note, even on exact keywords.
            carol_ctx = journal.build_context(
                'carol', collaborators=('alice', 'bob'),
                task_text='Fix secret zebra voucher bug', project='checkout',
            )
            self.assertNotIn('zebra', carol_ctx.lower())
            self.assertNotIn('voucher', carol_ctx.lower())
            self.assertIn('Public standup at 10', carol_ctx)

            # Bob's context DOES include his own observed private exchange and note.
            bob_ctx = journal.build_context('bob', collaborators=('alice',), task_text='zebra voucher', project='checkout')
            self.assertIn('zebra voucher', bob_ctx.lower())

    def test_count_once_idempotency(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'memory.jsonl'
            journal = MemoryJournal(path)
            ev = journal.record_event(
                run_id='run-1', project='billing', event_type='message_sent',
                audience=('alice', 'bob'), author='bob',
                data={'to': 'alice', 'kind': 'chat', 'text': 'Looks clean'},
            )
            self.assertEqual(journal.observe('alice', [ev.id, ev.id], run_id='run-1', project='billing'), [ev.id])
            lines_after_first_obs = len(path.read_text(encoding='utf-8').splitlines())

            # Repeating observe() returns [] and appends zero lines.
            self.assertEqual(journal.observe('alice', [ev.id], run_id='run-1', project='billing'), [])
            self.assertEqual(len(path.read_text(encoding='utf-8').splitlines()), lines_after_first_obs)
            self.assertEqual([e.id for e in journal.unprocessed_events('alice')], [ev.id])

            # Same event cited twice in one apply_updates() call AND in a second call is counted only once.
            created = journal.apply_updates('alice', [
                {'event_ids': [ev.id], 'coworker': 'bob', 'summary': 'Helpful note', 'technical_delta': 1, 'comfort_delta': 1},
                {'event_ids': [ev.id], 'coworker': 'bob', 'summary': 'Duplicate note', 'technical_delta': 1, 'comfort_delta': 1},
            ], run_id='run-1', project='billing')
            self.assertEqual(len(created), 1)
            lines_after_update = len(path.read_text(encoding='utf-8').splitlines())

            again = journal.apply_updates('alice', [
                {'event_ids': [ev.id], 'coworker': 'bob', 'summary': 'Replayed note', 'technical_delta': 1},
            ], run_id='run-1', project='billing')
            self.assertEqual(again, [])
            self.assertEqual(len(path.read_text(encoding='utf-8').splitlines()), lines_after_update)
            self.assertEqual(journal.unprocessed_events('alice'), [])
            self.assertEqual([e.id for e in journal.observed_events('alice')], [ev.id])

            rel = journal.relationships[('alice', 'bob')]
            self.assertEqual(rel.technical_score, 1)
            self.assertEqual(rel.comfort_score, 1)

    def test_independent_technical_and_comfort_scores_and_clamping(self):
        with TemporaryDirectory() as tmp:
            journal = MemoryJournal(Path(tmp) / 'memory.jsonl')
            events = [
                journal.record_event(
                    run_id=f'run-{i}', project='api', event_type='peer_reviewed',
                    audience=('alice', 'bob'), author='bob', task_id=f'T{i}',
                    data={'approved': False, 'comments': ['Edge case'], 'owner_id': 'alice'},
                )
                for i in range(1, 9)
            ]
            journal.observe('alice', [e.id for e in events], run_id='run-1', project='api')

            # First update: technical +1, comfort -1 (independent dimensions, out-of-range deltas clamped to +-1).
            journal.apply_updates('alice', [{
                'event_ids': [events[0].id], 'coworker': 'bob',
                'summary': 'Sharp review but curt tone', 'technical_delta': 5, 'comfort_delta': -9,
            }], run_id='run-1', project='api')
            rel = journal.relationships[('alice', 'bob')]
            self.assertEqual((rel.technical_score, rel.comfort_score), (1, -1))

            # Bool deltas are rejected (treated as 0); self/blank coworker forces deltas to 0 & no self relationship.
            journal.apply_updates('alice', [
                {'event_ids': [events[1].id], 'coworker': 'bob', 'summary': 'Bool test',
                 'technical_delta': True, 'comfort_delta': False},
                {'event_ids': [events[2].id], 'coworker': 'alice', 'summary': 'Self note',
                 'technical_delta': 1, 'comfort_delta': -1},
            ], run_id='run-2', project='api')
            self.assertEqual((rel.technical_score, rel.comfort_score), (1, -1))
            self.assertNotIn(('alice', 'alice'), journal.relationships)
            self.assertIsNone(journal.recollections['alice'][-1].coworker)
            self.assertEqual(journal.recollections['alice'][-1].technical_delta, 0)

            # Five more (+1, -1) updates clamp strictly to [+5, -5].
            for idx, ev in enumerate(events[3:], start=3):
                journal.apply_updates('alice', [{
                    'event_ids': [ev.id], 'coworker': 'bob', 'summary': f'Review {idx}',
                    'technical_delta': 1, 'comfort_delta': -1,
                }], run_id=f'run-{idx}', project='api')
            self.assertEqual((rel.technical_score, rel.comfort_score), (5, -5))

    def test_one_off_downgraded_and_second_independent_evidence_promotes_pattern(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'memory.jsonl'
            journal = MemoryJournal(path)
            e1 = journal.record_event(run_id='run-1', project='p1', event_type='message_sent',
                                      audience=('alice', 'bob'), author='bob', data={'text': 'note 1'})
            e2 = journal.record_event(run_id='run-1', project='p1', event_type='message_sent',
                                      audience=('alice', 'bob'), author='bob', data={'text': 'note 2'})
            e3 = journal.record_event(run_id='run-2', project='p2', event_type='message_sent',
                                      audience=('alice', 'bob'), author='bob', data={'text': 'note 3'})
            e4 = journal.record_event(run_id='run-2', project='p2', event_type='message_sent',
                                      audience=('alice', 'carol'), author='carol', data={'text': 'solo'})
            journal.observe('alice', [e1.id, e2.id, e3.id, e4.id], run_id='run-2', project='p2')

            # First incident claiming kind='pattern' (even with 2 event IDs in same first run) downgrades to recollection.
            first = journal.apply_updates('alice', [{
                'event_ids': [e1.id, e2.id], 'coworker': 'bob', 'kind': 'pattern',
                'summary': 'Bob double-checks error paths',
            }], run_id='run-1', project='p1')
            self.assertEqual(first[0].kind, 'recollection')
            rel = journal.relationships[('alice', 'bob')]
            self.assertEqual(len(rel.recollections), 1)
            self.assertEqual(rel.patterns, [])

            # Pattern without coworker always downgrades to recollection.
            no_cw = journal.apply_updates('alice', [{
                'event_ids': [e4.id], 'coworker': None, 'kind': 'pattern', 'summary': 'General note',
            }], run_id='run-2', project='p2')
            self.assertEqual(no_cw[0].kind, 'recollection')

            # Second independent run with new evidence promotes to pattern and survives rebuild.
            second = journal.apply_updates('alice', [{
                'event_ids': [e3.id], 'coworker': 'bob', 'kind': 'pattern',
                'summary': 'Bob consistently checks error handling before handoff',
            }], run_id='run-2', project='p2')
            self.assertEqual(second[0].kind, 'pattern')
            self.assertEqual(len(rel.patterns), 1)

            reloaded = MemoryJournal(path)
            self.assertEqual(len(reloaded.relationships[('alice', 'bob')].patterns), 1)
            self.assertEqual(reloaded.relationships[('alice', 'bob')].patterns[0].summary, second[0].summary)

    def test_build_context_priority_resolved_retrieval_and_max_chars(self):
        with TemporaryDirectory() as tmp:
            journal = MemoryJournal(Path(tmp) / 'memory.jsonl')
            # Fresh journal returns empty string.
            self.assertEqual(journal.build_context('alice', collaborators=('bob',), task_text='anything'), '')

            e1 = journal.record_event(
                run_id='run-1', project='legacy-billing', event_type='peer_reviewed',
                audience=('alice', 'bob'), author='bob', task_id='T1',
                data={'approved': True, 'comments': ['Watch invoice rounding'], 'owner_id': 'alice'},
            )
            e2 = journal.record_event(
                run_id='run-2', project='portal', event_type='message_sent',
                audience=('alice', 'bob'), author='bob', task_id='T2',
                data={'to': 'alice', 'kind': 'handoff', 'text': 'OAuth callback ready'},
            )
            e3 = journal.record_event(
                run_id='run-2', project='portal', event_type='message_sent',
                audience=('alice', 'carol'), author='carol', task_id='T3',
                data={'to': 'alice', 'kind': 'question', 'text': 'Need SQLite schema confirmation'},
            )
            journal.observe('alice', [e1.id, e2.id, e3.id], run_id='run-2', project='portal')

            journal.apply_updates('alice', [
                {'event_ids': [e1.id], 'coworker': 'bob', 'status': 'resolved',
                 'summary': 'Fixed decimal invoice rounding issue', 'technical_delta': 1},
                {'event_ids': [e2.id], 'coworker': 'bob', 'kind': 'pattern', 'status': 'resolved',
                 'summary': 'Bob sends clear handoff contracts', 'comfort_delta': 1},
                {'event_ids': [e3.id], 'coworker': 'carol', 'status': 'open',
                 'summary': 'Confirm SQLite migration columns with Carol'},
            ], run_id='run-2', project='portal')

            # Unrelated task_text omits resolved invoice incident.
            unrelated = journal.build_context(
                'alice', collaborators=('bob',), task_text='Update CSS colors for footer', project='portal',
            )
            self.assertIn('Collaborators:', unrelated)
            self.assertIn('bob: technical +1, comfort +1', unrelated)
            self.assertIn('Open commitments:', unrelated)
            self.assertIn('Confirm SQLite migration columns', unrelated)
            self.assertIn('Recent exchanges:', unrelated)
            self.assertIn(f'[#{e2.id}]', unrelated)
            self.assertNotIn('Relevant resolved history:', unrelated)
            self.assertNotIn('Fixed decimal invoice rounding issue', unrelated)

            # Strict section priority order: Collaborators -> Open commitments -> Recent exchanges -> Resolved history.
            related = journal.build_context(
                'alice', collaborators=('bob',), task_text='Audit invoice rounding totals', project='portal',
            )
            self.assertIn('Relevant resolved history:', related)
            self.assertIn('Fixed decimal invoice rounding issue', related)
            self.assertLess(related.index('Collaborators:'), related.index('Open commitments:'))
            self.assertLess(related.index('Open commitments:'), related.index('Recent exchanges:'))
            self.assertLess(related.index('Recent exchanges:'), related.index('Relevant resolved history:'))

            # Strict max_chars limits (including tight & tiny budgets, preserving highest priority first).
            for limit in (220, 90, 30, 10):
                bounded = journal.build_context(
                    'alice', collaborators=('bob',), task_text='Audit invoice rounding totals',
                    project='portal', max_chars=limit,
                )
                self.assertLessEqual(len(bounded), limit)
                self.assertTrue(bounded)
            tight = journal.build_context(
                'alice', collaborators=('bob',), task_text='Audit invoice rounding totals',
                project='portal', max_chars=140,
            )
            self.assertIn('Collaborators:', tight)
            self.assertNotIn('Relevant resolved history:', tight)
            self.assertEqual(journal.build_context('alice', max_chars=0), '')

    def test_deterministic_updates_resolution_and_cli_summary(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'memory.jsonl'
            journal = MemoryJournal(path)
            roster = ('alice', 'bob', 'carol', 'tomek')

            plan_ev = journal.record_event(
                run_id='run-1', project='helpdesk', event_type='plan_created', audience=roster, author='ewa',
                data={'tasks': [{'id': 'T1', 'owner': 'alice'}, {'id': 'T2', 'owner': 'bob'}]},
            )
            peer_flag = journal.record_event(
                run_id='run-1', project='helpdesk', event_type='peer_reviewed',
                audience=('bob', 'alice', 'tomek'), author='bob', task_id='T1',
                data={'approved': False, 'comments': ['Handle empty ticket list'], 'owner_id': 'alice'},
            )
            direct_q = journal.record_event(
                run_id='run-1', project='helpdesk', event_type='message_sent',
                audience=('carol', 'alice'), author='carol', task_id='T1',
                data={'to': 'alice', 'kind': 'question', 'text': 'What status enum should tickets use?'},
            )
            direct_chat = journal.record_event(
                run_id='run-1', project='helpdesk', event_type='message_sent',
                audience=('bob', 'alice'), author='bob', task_id='T1',
                data={'to': 'alice', 'kind': 'handoff', 'text': 'Seed fixtures ready'},
            )
            team_chat = journal.record_event(
                run_id='run-1', project='helpdesk', event_type='message_sent',
                audience=roster, author='bob',
                data={'to': 'team', 'kind': 'chat', 'text': 'Team broadcast'},
            )
            final_rej = journal.record_event(
                run_id='run-1', project='helpdesk', event_type='final_reviewed',
                audience=roster, author='tomek',
                data={'accepted': False, 'findings': [
                    {'task_id': 'T1', 'message': 'Missing 404 on unknown ticket'},
                    {'task_id': 'T2', 'message': 'Unrelated Bob finding'},
                ]},
            )
            journal.observe(
                'alice', [plan_ev.id, peer_flag.id, direct_q.id, direct_chat.id, team_chat.id, final_rej.id],
                run_id='run-1', project='helpdesk',
            )

            first_batch = journal.deterministic_updates('alice', run_id='run-1', project='helpdesk')
            first_recs = journal.apply_updates('alice', first_batch, run_id='run-1', project='helpdesk')
            # Should create: peer_flag (open, tech +1), direct_q (open), direct_chat (resolved), final_rej (open for T1 only).
            # Team broadcast does NOT create a coworker recollection.
            self.assertEqual(len(first_recs), 4)
            by_cw = {(r.coworker, r.status): r for r in first_recs}
            self.assertEqual(by_cw[('bob', 'open')].technical_delta, 1)
            self.assertIn(('carol', 'open'), by_cw)
            self.assertIn(('bob', 'resolved'), by_cw)
            self.assertIn(('tomek', 'open'), by_cw)
            self.assertNotIn('Unrelated Bob finding', by_cw[('tomek', 'open')].summary)

            # Note: direct_chat from bob was 'resolved', which auto-resolved bob's earlier open peer_flag on helpdesk!
            # Carol's open question and Tomek's open final_reviewed rejection remain open.
            open_before_finish = [r for r in journal.recollections['alice'] if r.status == 'open']
            self.assertEqual({r.coworker for r in open_before_finish}, {'carol', 'tomek'})

            # Run fails first -> records open outcome; then round 2 accepts & finishes -> resolves ALL open items.
            fail_ev = journal.record_event(
                run_id='run-1', project='helpdesk', event_type='run_finished', audience=roster,
                data={'success': False, 'status': 'max_rounds'},
            )
            journal.observe('alice', [fail_ev.id], run_id='run-1', project='helpdesk')
            fail_recs = journal.apply_updates(
                'alice', journal.deterministic_updates('alice', run_id='run-1', project='helpdesk'),
                run_id='run-1', project='helpdesk',
            )
            self.assertEqual(fail_recs[0].status, 'open')

            pass_ev = journal.record_event(
                run_id='run-2', project='helpdesk', event_type='run_finished', audience=roster,
                data={'success': True, 'status': 'accepted'},
            )
            journal.observe('alice', [pass_ev.id], run_id='run-2', project='helpdesk')
            pass_updates = journal.deterministic_updates('alice', run_id='run-2', project='helpdesk')
            self.assertEqual(len(pass_updates), 1)
            self.assertTrue(pass_updates[0]['resolves_ids'])
            journal.apply_updates('alice', pass_updates, run_id='run-2', project='helpdesk')

            # Every single recollection for alice on helpdesk is now resolved, including across disk reload.
            self.assertTrue(all(r.status == 'resolved' for r in journal.recollections['alice']))
            reloaded = MemoryJournal(path)
            self.assertTrue(all(r.status == 'resolved' for r in reloaded.recollections['alice']))

            # format_summary() & main() CLI inspect cleanly.
            summary = reloaded.format_summary()
            self.assertIn('Colleague: alice', summary)
            self.assertIn('-> bob: technical +1, comfort +0', summary)
            self.assertIn('resolved [#', summary)

            buf = io.StringIO()
            with redirect_stdout(buf):
                code = main([str(path)])
            self.assertEqual(code, 0)
            self.assertEqual(buf.getvalue().strip(), summary)

            proc = subprocess.run(
                [sys.executable, '-m', 'house.memory', str(path)],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn('Colleague: alice', proc.stdout)

    def test_input_validation_and_long_summary_truncation(self):
        with TemporaryDirectory() as tmp:
            journal = MemoryJournal(Path(tmp) / 'memory.jsonl')
            with self.assertRaises(ValueError):
                journal.record_event(run_id='', project='p', event_type='e', audience=['a'])
            with self.assertRaises(ValueError):
                journal.record_event(run_id='r', project='p', event_type='e', audience='alice')
            with self.assertRaises(ValueError):
                journal.record_event(run_id='r', project='p', event_type='e', audience=[])
            with self.assertRaises(ValueError):
                journal.record_event(run_id='r', project='p', event_type='e', audience=['a'], data='bad')

            ev = journal.record_event(run_id='r', project='p', event_type='e', audience=['a', 'a', 'b'])
            self.assertEqual(ev.audience, ('a', 'b'))
            with self.assertRaises(ValueError):
                journal.observe('a', '1', run_id='r', project='p')
            with self.assertRaises(ValueError):
                journal.observe('a', [True], run_id='r', project='p')

            journal.observe('a', [ev.id], run_id='r', project='p')
            recs = journal.apply_updates('a', [{
                'event_ids': [ev.id], 'coworker': 'b', 'summary': 'x' * 450,
            }], run_id='r', project='p')
            self.assertEqual(len(recs[0].summary), 300)

    def test_explicit_resolves_ids_same_batch_finish_and_cli_replay(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'memory.jsonl'
            journal = MemoryJournal(path)
            e1 = journal.record_event(run_id='r1', project='p1', event_type='message_sent',
                                      audience=('alice', 'bob'), author='bob',
                                      data={'to': 'alice', 'kind': 'question', 'text': 'Check schema'})
            e2 = journal.record_event(run_id='r2', project='p2', event_type='message_sent',
                                      audience=('alice', 'carol'), author='carol',
                                      data={'to': 'alice', 'kind': 'chat', 'text': 'Schema confirmed'})
            journal.observe('alice', [e1.id, e2.id], run_id='r2', project='p2')
            journal.observe('bob', [e1.id], run_id='r1', project='p1')

            a_open = journal.apply_updates('alice', [{
                'event_ids': [e1.id], 'coworker': 'bob', 'status': 'open', 'summary': 'Open schema question',
            }], run_id='r1', project='p1')[0]
            b_open = journal.apply_updates('bob', [{
                'event_ids': [e1.id], 'coworker': 'alice', 'status': 'open', 'summary': 'Bob private open note',
            }], run_id='r1', project='p1')[0]

            # Explicit resolves_ids resolves alice's earlier open item across projects, but NEVER touches bob's open item.
            journal.apply_updates('alice', [{
                'event_ids': [e2.id], 'coworker': 'carol', 'status': 'resolved',
                'summary': 'Schema settled', 'resolves_ids': [a_open.id, b_open.id],
            }], run_id='r2', project='p2')
            self.assertEqual(journal.recollections['alice'][0].status, 'resolved')
            self.assertEqual(journal.recollections['bob'][0].status, 'open')

            # Same-batch peer_reviewed(flagged) + final_reviewed(accepted) + run_finished(success=True) resolves all.
            e3 = journal.record_event(
                run_id='r3', project='p3', event_type='peer_reviewed',
                audience=('alice', 'bob'), author='bob', task_id='T1',
                data={'approved': False, 'comments': ['Fix edge case'], 'owner_id': 'alice'},
            )
            e4 = journal.record_event(
                run_id='r3', project='p3', event_type='final_reviewed',
                audience=('alice', 'bob', 'tomek'), author='tomek',
                data={'accepted': True, 'findings': []},
            )
            e5 = journal.record_event(
                run_id='r3', project='p3', event_type='run_finished',
                audience=('alice', 'bob', 'tomek'),
                data={'success': True, 'status': 'accepted'},
            )
            journal.observe('alice', [e3.id, e4.id, e5.id], run_id='r3', project='p3')
            batch = journal.deterministic_updates('alice', run_id='r3', project='p3')
            journal.apply_updates('alice', batch, run_id='r3', project='p3')

            reloaded = MemoryJournal(path)
            self.assertTrue(all(r.status == 'resolved' for r in reloaded.recollections['alice']))
            self.assertEqual(reloaded.recollections['bob'][0].status, 'open')

            # CLI --replay-until reproduces pre-resolution state cleanly.
            buf = io.StringIO()
            with redirect_stdout(buf):
                self.assertEqual(main([str(path), '--replay-until', str(a_open.id)]), 0)
            self.assertIn(f'open [#{a_open.id}]', buf.getvalue())


if __name__ == '__main__':
    unittest.main()
