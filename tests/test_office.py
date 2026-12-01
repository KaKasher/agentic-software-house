import json
import threading
import unittest
import urllib.error
import urllib.request

from house.office import MESSAGE_KINDS, OfficeMessage, OfficeServer


_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _request(url: str, *, method: str = 'GET', data: bytes | None = None,
             headers: dict[str, str] | None = None) -> tuple[int, dict]:
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with _OPENER.open(req, timeout=5.0) as response:
            return response.status, json.loads(response.read().decode('utf-8'))
    except urllib.error.HTTPError as error:
        try:
            body = json.loads(error.read().decode('utf-8'))
        finally:
            error.close()
        return error.code, body


def _post(base_url: str, payload: dict) -> tuple[int, dict]:
    return _request(
        f'{base_url}/messages',
        method='POST',
        data=json.dumps(payload).encode('utf-8'),
        headers={'Content-Type': 'application/json'},
    )


def _get(base_url: str, path: str) -> tuple[int, dict]:
    return _request(f'{base_url}{path}')


class OfficeServerTests(unittest.TestCase):
    def test_direct_and_team_delivery_audience_and_callbacks(self):
        sent: list[OfficeMessage] = []
        observed: list[tuple[str, list[int]]] = []

        with OfficeServer(
            ['carol', 'alice', 'bob'],
            on_sent=sent.append,
            on_observed=lambda agent, msgs: observed.append((agent, [m.id for m in msgs])),
        ) as office:
            status, body = _post(office.url, {
                'author': 'alice', 'to': 'bob', 'kind': 'handoff',
                'text': 'API schema ready', 'task_id': 'T1',
            })
            self.assertEqual(status, 200)
            self.assertIsNone(body['reply'])
            self.assertEqual(body['unread'], [])
            self.assertEqual(body['message'], {
                'id': 1, 'author': 'alice', 'to': 'bob', 'audience': ['alice', 'bob'],
                'kind': 'handoff', 'text': 'API schema ready', 'task_id': 'T1',
            })

            # Private alice -> bob message must NOT be visible to carol.
            status, carol_inbox = _get(office.url, '/messages?agent=carol')
            self.assertEqual(status, 200)
            self.assertEqual(carol_inbox['messages'], [])

            # Team broadcast reaches bob and carol, with sorted full audience.
            status, team_body = _post(office.url, {
                'author': 'alice', 'to': 'team', 'kind': 'chat', 'text': 'Ship window opens at 3pm',
            })
            self.assertEqual(status, 200)
            self.assertEqual(team_body['message']['audience'], ['alice', 'bob', 'carol'])

            # Carol sees only the team message, and reading twice returns empty.
            status, carol_first = _get(office.url, '/messages?agent=carol')
            self.assertEqual(status, 200)
            self.assertEqual([m['id'] for m in carol_first['messages']], [2])
            status, carol_second = _get(office.url, '/messages?agent=carol')
            self.assertEqual(status, 200)
            self.assertEqual(carol_second['messages'], [])

            # Bob posting drains bob's pending unread messages (both #1 and #2).
            status, bob_post = _post(office.url, {
                'author': 'bob', 'to': 'alice', 'kind': 'chat', 'text': 'Got both, thanks',
            })
            self.assertEqual(status, 200)
            self.assertEqual([m['id'] for m in bob_post['unread']], [1, 2])

            status, bob_after = _get(office.url, '/messages?agent=bob')
            self.assertEqual(status, 200)
            self.assertEqual(bob_after['messages'], [])

            # Alice sees bob's message (#3) once.
            status, alice_inbox = _get(office.url, '/messages?agent=alice')
            self.assertEqual(status, 200)
            self.assertEqual([m['id'] for m in alice_inbox['messages']], [3])

            # Long text is bounded cleanly to 2000 chars.
            status, long_body = _post(office.url, {
                'author': 'alice', 'to': 'alice', 'kind': 'chat', 'text': 'x' * 2500,
            })
            self.assertEqual(status, 200)
            self.assertEqual(len(long_body['message']['text']), 2000)
            self.assertEqual(long_body['message']['audience'], ['alice'])

        self.assertEqual([m.id for m in sent], [1, 2, 3, 4])
        self.assertEqual(observed, [('carol', [2]), ('bob', [1, 2]), ('alice', [3])])

    def test_idle_auto_reply_busy_cap_and_error_handling(self):
        seen_recent: list[list[int]] = []
        mode = {'behavior': 'reply'}
        sent: list[OfficeMessage] = []
        observed: list[tuple[str, list[int]]] = []

        def reply_fn(recipient_id: str, msg: OfficeMessage, recent: list[OfficeMessage]) -> str | None:
            seen_recent.append([m.id for m in recent])
            if mode['behavior'] == 'error':
                raise RuntimeError('model server unavailable')
            if mode['behavior'] == 'none':
                return '   '
            return f'{recipient_id} answer to {msg.kind}: ok'

        with OfficeServer(
            ['alice', 'bob', 'carol'],
            on_sent=sent.append,
            on_observed=lambda agent, msgs: observed.append((agent, [m.id for m in msgs])),
            reply_fn=reply_fn,
            max_replies_per_author=2,
        ) as office:
            # Private alice <-> carol message must NOT leak into bob's recent context.
            status, _ = _post(office.url, {
                'author': 'alice', 'to': 'carol', 'kind': 'chat', 'text': 'secret',
            })
            self.assertEqual(status, 200)

            # Idle bob replies synchronously to question.
            status, q1 = _post(office.url, {
                'author': 'alice', 'to': 'bob', 'kind': 'question',
                'text': 'Which port?', 'task_id': 'T2',
            })
            self.assertEqual(status, 200)
            self.assertEqual(seen_recent[-1], [])
            self.assertIsNotNone(q1['reply'])
            self.assertEqual(q1['reply']['author'], 'bob')
            self.assertEqual(q1['reply']['to'], 'alice')
            self.assertEqual(q1['reply']['kind'], 'chat')
            self.assertEqual(q1['reply']['task_id'], 'T2')
            self.assertEqual(q1['reply']['text'], 'bob answer to question: ok')

            # Neither alice nor bob sees already-handled messages again.
            self.assertEqual(_get(office.url, '/messages?agent=alice')[1]['messages'], [])
            self.assertEqual(_get(office.url, '/messages?agent=bob')[1]['messages'], [])

            # Non-reply kinds, team questions, and self-questions do not trigger auto-reply.
            for payload in (
                {'author': 'alice', 'to': 'bob', 'kind': 'handoff', 'text': 'Done'},
                {'author': 'alice', 'to': 'team', 'kind': 'question', 'text': 'Anyone free?'},
                {'author': 'alice', 'to': 'alice', 'kind': 'help', 'text': 'Note to self'},
            ):
                status, res = _post(office.url, payload)
                self.assertEqual(status, 200)
                self.assertIsNone(res['reply'])

            # Drain bob's inbox from the handoff + team message.
            _get(office.url, '/messages?agent=bob')

            # Busy recipient does NOT auto-reply; message waits in recipient's inbox instead.
            with office.busy('bob'):
                status, busy_res = _post(office.url, {
                    'author': 'alice', 'to': 'bob', 'kind': 'help', 'text': 'Need review',
                })
                self.assertEqual(status, 200)
                self.assertIsNone(busy_res['reply'])
            status, bob_inbox = _get(office.url, '/messages?agent=bob')
            self.assertEqual(status, 200)
            self.assertEqual([m['text'] for m in bob_inbox['messages']], ['Need review'])

            # Exception inside reply_fn degrades gracefully to reply: None and keeps message unread.
            mode['behavior'] = 'error'
            status, err_res = _post(office.url, {
                'author': 'alice', 'to': 'bob', 'kind': 'question', 'text': 'Will this crash?',
            })
            self.assertEqual(status, 200)
            self.assertIsNone(err_res['reply'])
            status, bob_after_err = _get(office.url, '/messages?agent=bob')
            self.assertEqual([m['text'] for m in bob_after_err['messages']], ['Will this crash?'])

            # Blank reply also degrades cleanly to reply: None without consuming reply cap.
            mode['behavior'] = 'none'
            status, blank_res = _post(office.url, {
                'author': 'alice', 'to': 'bob', 'kind': 'help', 'text': 'Any thoughts?',
            })
            self.assertEqual(status, 200)
            self.assertIsNone(blank_res['reply'])

            # Second successful reply for alice reaches max_replies_per_author=2.
            mode['behavior'] = 'reply'
            status, q2 = _post(office.url, {
                'author': 'alice', 'to': 'bob', 'kind': 'help', 'text': 'Second help',
            })
            self.assertEqual(status, 200)
            self.assertEqual(q2['reply']['text'], 'bob answer to help: ok')
            # Bob's recent context excludes private alice -> carol message #1.
            self.assertNotIn(1, seen_recent[-1])

            # Third question from alice is capped; no auto-reply.
            status, q3 = _post(office.url, {
                'author': 'alice', 'to': 'bob', 'kind': 'question', 'text': 'Third question',
            })
            self.assertEqual(status, 200)
            self.assertIsNone(q3['reply'])

            # Carol has her own independent per-author reply allowance.
            status, carol_q = _post(office.url, {
                'author': 'carol', 'to': 'bob', 'kind': 'question', 'text': 'Carol question',
            })
            self.assertEqual(status, 200)
            self.assertEqual(carol_q['reply']['text'], 'bob answer to question: ok')

        self.assertTrue(any(agent == 'alice' and q1['reply']['id'] in ids for agent, ids in observed))
        self.assertTrue(any(m.id == q1['reply']['id'] for m in sent))

    def test_reply_fn_runs_without_holding_lock(self):
        entered = threading.Event()
        release = threading.Event()

        def slow_reply(recipient_id: str, msg: OfficeMessage, recent: list[OfficeMessage]) -> str:
            entered.set()
            release.wait(timeout=5.0)
            return 'slow reply done'

        with OfficeServer(['alice', 'bob', 'carol'], reply_fn=slow_reply) as office:
            result: dict = {}

            def ask_bob():
                result['resp'] = _post(office.url, {
                    'author': 'alice', 'to': 'bob', 'kind': 'question', 'text': 'Blocking check',
                })

            worker = threading.Thread(target=ask_bob)
            worker.start()
            self.assertTrue(entered.wait(timeout=3.0))

            # While bob's reply_fn is blocked, carol can still POST and GET immediately.
            status, fast = _post(office.url, {
                'author': 'carol', 'to': 'team', 'kind': 'chat', 'text': 'Unblocked',
            })
            self.assertEqual(status, 200)
            self.assertEqual(fast['message']['text'], 'Unblocked')
            self.assertEqual(_get(office.url, '/messages?agent=carol')[0], 200)

            release.set()
            worker.join(timeout=5.0)
            self.assertFalse(worker.is_alive())
            self.assertEqual(result['resp'][0], 200)
            self.assertEqual(result['resp'][1]['reply']['text'], 'slow reply done')

    def test_invalid_requests_return_400_and_unknown_routes_return_404(self):
        self.assertEqual(MESSAGE_KINDS, frozenset({'question', 'help', 'handoff', 'chat'}))
        with self.assertRaises(ValueError):
            OfficeServer([])
        with self.assertRaises(ValueError):
            OfficeServer(['team'])

        with OfficeServer(['alice', 'bob']) as office:
            bad_payloads = [
                {'author': 'unknown', 'to': 'bob', 'kind': 'chat', 'text': 'hi'},
                {'author': ['alice'], 'to': 'bob', 'kind': 'chat', 'text': 'hi'},
                {'author': 'alice', 'to': 'nobody', 'kind': 'chat', 'text': 'hi'},
                {'author': 'alice', 'to': 'bob', 'kind': 'urgent', 'text': 'hi'},
                {'author': 'alice', 'to': 'bob', 'kind': 'chat', 'text': '   '},
                {'author': 'alice', 'to': 'bob', 'kind': 'chat', 'text': 123},
                {'author': 'alice', 'to': 'bob', 'kind': 'chat', 'text': 'hi', 'task_id': 99},
            ]
            for payload in bad_payloads:
                status, body = _post(office.url, payload)
                self.assertEqual(status, 400, payload)
                self.assertIn('error', body)

            # Malformed JSON & non-object JSON return 400.
            for raw in (b'{not json', b'[]', b''):
                status, body = _request(
                    f'{office.url}/messages', method='POST', data=raw,
                    headers={'Content-Type': 'application/json'},
                )
                self.assertEqual(status, 400, raw)
                self.assertIn('error', body)

            # Missing, blank, duplicate, or unknown agent query param returns 400.
            for path in (
                '/messages',
                '/messages?agent=',
                '/messages?agent=alice&agent=bob',
                '/messages?agent=ghost',
            ):
                status, body = _get(office.url, path)
                self.assertEqual(status, 400, path)
                self.assertIn('error', body)

            # Unknown routes return 404.
            self.assertEqual(_get(office.url, '/health')[0], 404)
            self.assertEqual(_request(
                f'{office.url}/other', method='POST', data=b'{}',
                headers={'Content-Type': 'application/json'},
            )[0], 404)

    def test_concurrent_requests_and_context_manager_cleanup(self):
        agents = ['alice', 'bob', 'carol', 'dave']
        per_agent_posts = 12
        errors: list[Exception] = []
        observed_ids: dict[str, list[int]] = {agent: [] for agent in agents}
        obs_lock = threading.Lock()

        with OfficeServer(agents) as office:
            saved_url = office.url
            self.assertIsNotNone(saved_url)

            def poster(agent: str):
                try:
                    for idx in range(per_agent_posts):
                        target = 'team' if idx % 2 == 0 else agents[(agents.index(agent) + 1) % len(agents)]
                        status, body = _post(office.url, {
                            'author': agent, 'to': target, 'kind': 'chat',
                            'text': f'{agent}-{idx}',
                        })
                        if status != 200:
                            raise AssertionError(f'Unexpected status {status}: {body}')
                        with obs_lock:
                            observed_ids[agent].extend(m['id'] for m in body['unread'])
                except Exception as exc:
                    errors.append(exc)

            def reader(agent: str):
                try:
                    for _ in range(per_agent_posts):
                        status, body = _get(office.url, f'/messages?agent={agent}')
                        if status != 200:
                            raise AssertionError(f'Unexpected status {status}: {body}')
                        with obs_lock:
                            observed_ids[agent].extend(m['id'] for m in body['messages'])
                except Exception as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=poster, args=(a,)) for a in agents]
            threads += [threading.Thread(target=reader, args=(a,)) for a in agents]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=10.0)
                self.assertFalse(thread.is_alive())

            self.assertEqual(errors, [])

            # Final drain collects any messages posted after the reader threads exited.
            for agent in agents:
                status, body = _get(office.url, f'/messages?agent={agent}')
                self.assertEqual(status, 200)
                observed_ids[agent].extend(m['id'] for m in body['messages'])

            total = len(agents) * per_agent_posts
            self.assertEqual([m.id for m in office.messages], list(range(1, total + 1)))

            for agent in agents:
                expected = [m.id for m in office.messages if agent in m.audience and m.author != agent]
                # No duplicate deliveries across concurrent GETs and POST drains.
                self.assertEqual(len(observed_ids[agent]), len(set(observed_ids[agent])))
                self.assertEqual(sorted(observed_ids[agent]), expected)

        # Server is stopped cleanly on context exit.
        self.assertIsNone(office.url)
        with self.assertRaises(urllib.error.URLError):
            _get(saved_url, '/messages?agent=alice')


if __name__ == '__main__':
    unittest.main()
