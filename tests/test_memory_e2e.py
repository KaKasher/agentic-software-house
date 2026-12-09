from contextlib import redirect_stderr
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest
from unittest.mock import patch

from house.__main__ import main as cli_main
from house.live import LiveBackend, LiveConfig
from house.llm import Endpoint
from house.memory import DEFAULT_MEMORY_PATH, MemoryJournal
from house.orchestrator import run_project
from house.servers import ServerManager, ServerSpec
from house.workspace import Workspace
from tests.helpers import (
    ROOT,
    chat_reply as _chat_reply,
    free_port as _free_port,
    mock_json_server as mock_llm_server,
    text_reply as _text_reply,
    write_fake_node as _write_fake_node,
)

FAKE_NODE_MEMORY = dedent('''\
    import json
    import os
    from pathlib import Path
    import sys
    from urllib.request import Request, urlopen

    req = json.load(sys.stdin)
    log_path = os.environ.get('MEMORY_TEST_WORKER_LOG')
    if log_path:
        with Path(log_path).open('a', encoding='utf-8') as log:
            log.write(json.dumps(req) + '\\n')

    cwd = Path.cwd()
    task_id = req['task_id']
    if task_id == 'booking_api':
        mode = 'global'
        if req.get('office_url'):
            payload = json.dumps({
                'author': req['agent_id'],
                'to': 'zaneta-zaba',
                'kind': 'question',
                'text': 'Should zebra-booking-lock be per room or global?',
                'task_id': task_id,
            }).encode('utf-8')
            post = Request(
                f"{req['office_url']}/messages",
                data=payload,
                headers={'Content-Type': 'application/json'},
                method='POST',
            )
            with urlopen(post, timeout=5) as resp:
                data = json.loads(resp.read().decode('utf-8'))
            if data.get('reply') and 'per-room' in data['reply']['text']:
                mode = 'per-room'
        (cwd / 'booking_api.py').write_text(f'LOCK_MODE = {mode!r}\\n', encoding='utf-8')
    else:
        (cwd / f'{task_id}.py').write_text(f'TASK = {task_id!r}\\n', encoding='utf-8')

    print(json.dumps({
        'type': 'result', 'success': True, 'turns': 1,
        'session_file': None, 'loop_redirects': 0, 'handoff': None,
        'usage': {'prompt_tokens': 25, 'completion_tokens': 10, 'total_tokens': 35},
    }), flush=True)
''')

MANAGED_MEMORY_SERVER = dedent('''\
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import json
    import os
    import re
    import signal
    import sys

    role, port = sys.argv[1], int(sys.argv[2])

    def handle_term(_sig, _frame):
        os._exit(0)

    signal.signal(signal.SIGTERM, handle_term)

    class ReusableServer(ThreadingHTTPServer):
        allow_reuse_address = True

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == '/health':
                body = b'{"status":"ok"}'
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_error(404)

        def do_POST(self):
            length = int(self.headers.get('Content-Length', 0))
            body = json.loads(self.rfile.read(length).decode('utf-8'))
            schema = body.get('response_format', {}).get('json_schema', {}).get('name')
            if role == 'planner' and schema == 'project_plan':
                reply = {
                    'tasks': [{
                        'id': 'app', 'description': 'Write app.py',
                        'depends_on': [], 'context_k': 32, 'owner': 'michal-taczka',
                    }],
                    'acceptance_criteria': ['app.py exists'],
                }
            elif role == 'planner' and schema == 'final_review':
                reply = {'accepted': True, 'findings': []}
            elif role == 'worker' and schema == 'peer_review':
                reply = {'approved': True, 'comments': ['Looks good']}
            elif schema == 'memory_reflection':
                user_text = body['messages'][-1]['content']
                ids = [int(m) for m in re.findall(r'\\[#(\\d+)\\]', user_text)]
                reply = {'updates': [{
                    'event_ids': [ids[-1]], 'coworker': None, 'kind': 'recollection',
                    'status': 'resolved', 'summary': f'Reflected via {role} server.',
                    'technical_delta': 0, 'comfort_delta': 0,
                }]} if ids else {'updates': []}
            else:
                self.send_error(500)
                return
            payload = {
                'choices': [{
                    'finish_reason': 'stop',
                    'message': {'role': 'assistant', 'content': json.dumps(reply)},
                }],
            }
            raw = json.dumps(payload).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, _format, *args):
            pass

    ReusableServer(('127.0.0.1', port), Handler).serve_forever()
''')


def _event_ids(text: str, needle: str | None = None) -> list[int]:
    ids = []
    for line in text.splitlines():
        if needle is not None and needle not in line:
            continue
        if match := re.search(r'\[#(\d+)\]', line):
            ids.append(int(match.group(1)))
    return ids


class MemoryE2ETests(unittest.TestCase):
    def test_cross_project_memory_carryover_and_privacy_isolation(self):
        plan_prompts: list[str] = []
        review_prompts: list[str] = []
        peer_prompts: list[tuple[str, str]] = []
        reflection_calls: list[tuple[str, str]] = []
        office_replies: list[dict] = []

        def planner_handler(req):
            msgs = req['body']['messages']
            sys_prompt, user_prompt = msgs[0]['content'], msgs[-1]['content']
            usage = {'prompt_tokens': 40, 'completion_tokens': 15, 'total_tokens': 55}
            if req['schema'] == 'project_plan':
                plan_prompts.append(user_prompt)
                if len(plan_prompts) == 1:
                    return 200, _chat_reply({
                        'tasks': [
                            {'id': 'booking_api', 'description': 'Implement booking lock API in booking_api.py',
                             'depends_on': [], 'context_k': 32, 'owner': 'michal-taczka'},
                            {'id': 'booking_store', 'description': 'Implement booking storage in booking_store.py',
                             'depends_on': ['booking_api'], 'context_k': 32, 'owner': 'zaneta-zaba'},
                        ],
                        'acceptance_criteria': ['booking_api uses per-room lock'],
                    }, usage=usage)
                return 200, _chat_reply({
                    'tasks': [
                        {'id': 'tickets_api', 'description': 'Implement helpdesk ticket API in tickets_api.py',
                         'depends_on': [], 'context_k': 32, 'owner': 'michal-taczka'},
                        {'id': 'tickets_store', 'description': 'Implement helpdesk storage in tickets_store.py',
                         'depends_on': ['tickets_api'], 'context_k': 32, 'owner': 'zaneta-zaba'},
                        {'id': 'tickets_ui', 'description': 'Build helpdesk UI and zebra-booking-lock status view',
                         'depends_on': [], 'context_k': 32, 'owner': 'jan-pieprzyca'},
                    ],
                    'acceptance_criteria': ['helpdesk modules exist'],
                }, usage=usage)
            if req['schema'] == 'final_review':
                review_prompts.append(user_prompt)
                return 200, _chat_reply({'accepted': True, 'findings': []}, usage=usage)
            if req['schema'] == 'memory_reflection':
                reflection_calls.append((sys_prompt, user_prompt))
                all_ids = _event_ids(user_prompt)
                is_booking = 'Project: booking' in user_prompt
                if is_booking and 'Żaneta Żaba' in sys_prompt:
                    secret_ids = _event_ids(user_prompt, 'zebra-booking-lock')
                    return 200, _chat_reply({'updates': [{
                        'event_ids': secret_ids[:1], 'coworker': 'michal-taczka', 'kind': 'recollection',
                        'status': 'open', 'summary': 'Michał rushed zebra-booking-lock question but delivered cleanly',
                        'technical_delta': 1, 'comfort_delta': -1,
                    }]}, usage=usage)
                if is_booking and 'Michał Taczka' in sys_prompt:
                    secret_ids = _event_ids(user_prompt, 'zebra-booking-lock')
                    return 200, _chat_reply({'updates': [{
                        'event_ids': secret_ids[:1], 'coworker': 'zaneta-zaba', 'kind': 'recollection',
                        'status': 'open', 'summary': 'Żaneta nailed zebra-booking-lock details with blunt tone',
                        'technical_delta': 1, 'comfort_delta': -1,
                    }]}, usage=usage)
                if is_booking and 'Ewa Borsuk' in sys_prompt:
                    return 200, _chat_reply({'updates': [{
                        'event_ids': all_ids[-1:], 'coworker': 'michal-taczka', 'kind': 'recollection',
                        'status': 'open', 'summary': 'Michał needed clear lock specs on booking',
                        'technical_delta': 1, 'comfort_delta': 0,
                    }]}, usage=usage)
                return 200, _chat_reply({'updates': [{
                    'event_ids': all_ids[-1:], 'coworker': None, 'kind': 'recollection',
                    'status': 'resolved', 'summary': 'Wrapped up project smoothly.',
                    'technical_delta': 0, 'comfort_delta': 0,
                }]}, usage=usage)
            return 400, {'error': f"unexpected planner schema {req['schema']}"}

        def worker_handler(req):
            if req['schema'] == 'peer_review':
                msgs = req['body']['messages']
                peer_prompts.append((msgs[0]['content'], msgs[-1]['content']))
                return 200, _chat_reply(
                    {'approved': True, 'comments': ['Clean diff']},
                    usage={'prompt_tokens': 20, 'completion_tokens': 5, 'total_tokens': 25},
                )
            if req['schema'] is None:
                office_replies.append(req['body'])
                return 200, _text_reply(
                    'Use a per-room key for zebra-booking-lock.',
                    usage={'prompt_tokens': 15, 'completion_tokens': 8, 'total_tokens': 23},
                )
            return 400, {'error': f"unexpected worker schema {req['schema']}"}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, _), \
                mock_llm_server(worker_handler) as (worker_url, _):
            root = Path(temp)
            _write_fake_node(root, FAKE_NODE_MEMORY)
            journal_path = root / 'memory.jsonl'
            env_base = {**os.environ, 'PATH': str(root) + os.pathsep + os.environ['PATH']}

            # Run 1: booking project with private Michał -> Żaneta office chat
            log1 = root / 'workers-run1.ndjson'
            out1 = root / 'run-booking'
            proc1 = subprocess.run(
                [
                    sys.executable, '-m', 'house', '--backend', 'live',
                    '--brief', 'Build booking API and storage modules.',
                    '--check', f'{sys.executable} -c "import booking_api; assert booking_api.LOCK_MODE == \'per-room\'"',
                    '--planner-url', planner_url, '--planner-model', 'mock-inkling',
                    '--pi-url', worker_url, '--pi-model', 'mock-nanbeige',
                    '--memory', str(journal_path), '--project', 'booking',
                    '--workers', '1', '--rounds', '2', '--out', str(out1),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=30,
                env={**env_base, 'MEMORY_TEST_WORKER_LOG': str(log1)},
            )
            self.assertEqual(proc1.returncode, 0, proc1.stdout + proc1.stderr)
            self.assertEqual(len(office_replies), 1)
            self.assertIn('Żaneta Żaba', office_replies[0]['messages'][0]['content'])

            # Jan's Run 1 reflection prompt must never see Michał/Żaneta's private exchange
            jan_reflections = [u for s, u in reflection_calls if 'Jan Pieprzyca' in s]
            self.assertEqual(len(jan_reflections), 1)
            self.assertNotIn('zebra-booking-lock', jan_reflections[0])

            report1 = json.loads((out1 / 'report.json').read_text(encoding='utf-8'))
            self.assertEqual(report1['memory_journal'], str(journal_path))
            self.assertTrue(report1['memory_updates'])
            self.assertGreater(report1['usage']['by_phase']['memory_reflection']['total_tokens'], 0)

            # Run 2: helpdesk project reusing the same memory journal
            log2 = root / 'workers-run2.ndjson'
            out2 = root / 'run-helpdesk'
            proc2 = subprocess.run(
                [
                    sys.executable, '-m', 'house', '--backend', 'live',
                    '--brief', 'Build helpdesk ticketing API, storage, and UI.',
                    '--check', f'{sys.executable} -c "import tickets_api, tickets_store, tickets_ui"',
                    '--planner-url', planner_url, '--planner-model', 'mock-inkling',
                    '--pi-url', worker_url, '--pi-model', 'mock-nanbeige',
                    '--memory', str(journal_path), '--project', 'helpdesk',
                    '--workers', '2', '--rounds', '2', '--out', str(out2),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=30,
                env={**env_base, 'MEMORY_TEST_WORKER_LOG': str(log2)},
            )
            self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)

            # Ewa's planner prompt, peer reviewers, and Tomek's final review in Run 2 receive private memory
            self.assertEqual(len(plan_prompts), 2)
            self.assertNotIn('Private memory:', plan_prompts[0])
            self.assertIn('Private memory:', plan_prompts[1])
            self.assertIn('Michał needed clear lock specs on booking', plan_prompts[1])
            self.assertEqual(len(review_prompts), 2)
            self.assertIn('Private memory:', review_prompts[1])
            self.assertTrue(any(
                'Żaneta Żaba' in s and 'Private memory:' in u and 'michal-taczka: technical +1, comfort -1' in u
                for s, u in peer_prompts
            ))

            worker_calls_2 = [json.loads(line) for line in log2.read_text(encoding='utf-8').splitlines()]
            by_task_2 = {call['task_id']: call for call in worker_calls_2}

            # Żaneta's Pi system_prompt includes her private relationship & note about collaborator Michał
            zaneta_prompt = by_task_2['tickets_store']['system_prompt']
            self.assertIn('Private memory:', zaneta_prompt)
            self.assertIn('michal-taczka: technical +1, comfort -1', zaneta_prompt)
            self.assertIn('Michał rushed zebra-booking-lock question', zaneta_prompt)

            # Jan's Pi system_prompt NEVER contains Michał/Żaneta's private exchange or secret token
            jan_prompt = by_task_2['tickets_ui']['system_prompt']
            self.assertNotIn('zebra-booking-lock', jan_prompt)
            self.assertNotIn('per-room key', jan_prompt)
            self.assertNotIn('Michał rushed', jan_prompt)
            self.assertNotIn('Żaneta nailed', jan_prompt)

            report2 = json.loads((out2 / 'report.json').read_text(encoding='utf-8'))
            self.assertEqual(report2['memory_journal'], str(journal_path))
            self.assertTrue(report2['memory_updates'])
            self.assertGreater(report2['usage']['by_phase']['memory_reflection']['total_tokens'], 0)

            # Single append-only JSONL journal has zero company_id keys and reloads cleanly
            raw_records = [json.loads(line) for line in journal_path.read_text(encoding='utf-8').splitlines() if line.strip()]
            self.assertTrue(raw_records)
            self.assertTrue(all('company_id' not in rec for rec in raw_records))
            reloaded = MemoryJournal(journal_path)
            z_rel = reloaded.relationships[('zaneta-zaba', 'michal-taczka')]
            m_rel = reloaded.relationships[('michal-taczka', 'zaneta-zaba')]
            self.assertEqual((z_rel.technical_score, z_rel.comfort_score), (1, -1))
            self.assertEqual((m_rel.technical_score, m_rel.comfort_score), (1, -1))
            jan_ctx = reloaded.build_context(
                'jan-pieprzyca', collaborators=('michal-taczka', 'zaneta-zaba'),
                task_text='zebra-booking-lock', project='helpdesk',
            )
            self.assertNotIn('zebra-booking-lock', jan_ctx)

    def test_deterministic_mode_fallback_and_zero_extra_server_swaps(self):
        reflection_calls: list[str] = []
        fail_reflection = {'enabled': False}

        def planner_handler(req):
            if req['schema'] == 'project_plan':
                return 200, _chat_reply({
                    'tasks': [{
                        'id': 'app', 'description': 'Write app.py',
                        'depends_on': [], 'context_k': 32, 'owner': 'michal-taczka',
                    }],
                    'acceptance_criteria': ['app.py exists'],
                })
            if req['schema'] == 'final_review':
                return 200, _chat_reply({'accepted': True, 'findings': []})
            if req['schema'] == 'memory_reflection':
                reflection_calls.append(req['body']['messages'][0]['content'])
                if fail_reflection['enabled']:
                    return 500, {'error': 'reflection failed'}
                return 200, _chat_reply({'updates': []})
            return 400, {'error': f"unexpected schema {req['schema']}"}

        with TemporaryDirectory() as temp, \
                mock_llm_server(planner_handler) as (planner_url, _), \
                mock_llm_server(lambda _req: (200, _chat_reply({'approved': True, 'comments': ['Good']}))) as (worker_url, _):
            root = Path(temp)
            _write_fake_node(root, FAKE_NODE_MEMORY)
            env = {**os.environ, 'PATH': str(root) + os.pathsep + os.environ['PATH']}

            # 1. --no-memory-reflection skips LLM reflection and persists deterministic updates
            det_journal = root / 'det.jsonl'
            out_det = root / 'run-det'
            proc_det = subprocess.run(
                [
                    sys.executable, '-m', 'house', '--backend', 'live',
                    '--brief', 'Build app.py.',
                    '--check', f'{sys.executable} -c "import app"',
                    '--planner-url', planner_url, '--planner-model', 'mock-inkling',
                    '--pi-url', worker_url, '--pi-model', 'mock-nanbeige',
                    '--memory', str(det_journal), '--project', 'det-proj', '--no-memory-reflection',
                    '--out', str(out_det),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=30, env=env,
            )
            self.assertEqual(proc_det.returncode, 0, proc_det.stdout + proc_det.stderr)
            self.assertEqual(reflection_calls, [])
            det_report = json.loads((out_det / 'report.json').read_text(encoding='utf-8'))
            self.assertEqual(det_report['memory_journal'], str(det_journal))
            self.assertTrue(det_report['memory_updates'])
            self.assertNotIn('memory_reflection', det_report['usage']['by_phase'])
            det_reloaded = MemoryJournal(det_journal)
            self.assertTrue(det_reloaded.recollections)
            self.assertTrue(all(
                r.project == 'det-proj' for recs in det_reloaded.recollections.values() for r in recs
            ))

            # 2. HTTP 500 during LLM reflection falls back cleanly to deterministic updates
            fail_reflection['enabled'] = True
            fb_journal = root / 'fallback.jsonl'
            out_fb = root / 'run-fb'
            proc_fb = subprocess.run(
                [
                    sys.executable, '-m', 'house', '--backend', 'live',
                    '--brief', 'Build app.py.',
                    '--check', f'{sys.executable} -c "import app"',
                    '--planner-url', planner_url, '--planner-model', 'mock-inkling',
                    '--pi-url', worker_url, '--pi-model', 'mock-nanbeige',
                    '--memory', str(fb_journal), '--project', 'fb-proj',
                    '--out', str(out_fb),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=30, env=env,
            )
            self.assertEqual(proc_fb.returncode, 0, proc_fb.stdout + proc_fb.stderr)
            self.assertGreater(len(reflection_calls), 0)
            fb_report = json.loads((out_fb / 'report.json').read_text(encoding='utf-8'))
            self.assertTrue(fb_report['success'])
            self.assertTrue(fb_report['memory_updates'])
            self.assertTrue(MemoryJournal(fb_journal).recollections)

            # 3. Managed ServerManager: finalize_memory triggers ZERO extra swaps (planner-active & worker-active)
            server_script = root / 'managed_mem_server.py'
            server_script.write_text(MANAGED_MEMORY_SERVER, encoding='utf-8')
            planner_port, worker_port = _free_port(), _free_port()
            specs = {
                'planner': ServerSpec(
                    name='planner',
                    command=(sys.executable, str(server_script), 'planner', str(planner_port)),
                    base_url=f'http://127.0.0.1:{planner_port}', model='mock-inkling', health_timeout=10.0,
                ),
                'worker': ServerSpec(
                    name='worker',
                    command=(sys.executable, str(server_script), 'worker', str(worker_port)),
                    base_url=f'http://127.0.0.1:{worker_port}', model='mock-nanbeige', health_timeout=10.0,
                ),
            }
            seed = root / 'seed'
            seed.mkdir()

            # Case A: accepted run ends on planner -> reflection reuses planner with 0 swaps
            ws_a = Workspace(seed, root / 'managed-planner')
            mem_a = MemoryJournal(root / 'managed-a.jsonl')
            cfg_a = LiveConfig(
                planner=Endpoint(specs['planner'].base_url, 'mock-inkling', timeout=10.0),
                worker=Endpoint(specs['worker'].base_url, 'mock-nanbeige', timeout=10.0),
                check_command=f'{sys.executable} -c "import app"',
            )
            with ServerManager(specs, ws_a.output / 'server-logs', emit=lambda _: None, poll_interval=0.05) as servers:
                backend_a = LiveBackend(
                    cfg_a, ws_a, servers=servers, memory=mem_a,
                    project_name='managed-a', run_id='run-a', emit=lambda _: None,
                )
                with patch.dict(os.environ, {'PATH': str(root) + os.pathsep + os.environ['PATH']}):
                    res_a = run_project('Write app.py', backend_a, ws_a, max_rounds=1, max_workers=1, emit=lambda _: None)
                self.assertTrue(res_a.success)
                self.assertEqual(servers.active, 'planner')
                before_a = list(servers.transitions)
                updates_a = backend_a.finalize_memory(res_a)
                self.assertEqual(servers.transitions, before_a)
                self.assertTrue(updates_a)
                self.assertTrue(any('planner server' in u['summary'] for u in updates_a))

            # Case B: check fails on max_rounds=1 -> ends on worker -> reflection reuses worker with 0 swaps
            ws_b = Workspace(seed, root / 'managed-worker')
            mem_b = MemoryJournal(root / 'managed-b.jsonl')
            cfg_b = LiveConfig(
                planner=Endpoint(specs['planner'].base_url, 'mock-inkling', timeout=10.0),
                worker=Endpoint(specs['worker'].base_url, 'mock-nanbeige', timeout=10.0),
                check_command=f'{sys.executable} -c "import sys; sys.exit(1)"',
            )
            with ServerManager(specs, ws_b.output / 'server-logs', emit=lambda _: None, poll_interval=0.05) as servers:
                backend_b = LiveBackend(
                    cfg_b, ws_b, servers=servers, memory=mem_b,
                    project_name='managed-b', run_id='run-b', emit=lambda _: None,
                )
                with patch.dict(os.environ, {'PATH': str(root) + os.pathsep + os.environ['PATH']}):
                    res_b = run_project('Write app.py', backend_b, ws_b, max_rounds=1, max_workers=1, emit=lambda _: None)
                self.assertFalse(res_b.success)
                self.assertEqual(servers.active, 'worker')
                before_b = list(servers.transitions)
                updates_b = backend_b.finalize_memory(res_b)
                self.assertEqual(servers.transitions, before_b)
                self.assertTrue(updates_b)
                self.assertTrue(any('worker server' in u['summary'] for u in updates_b))

    def test_cli_memory_flags_validation(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            for argv in (
                ['--backend', 'scripted', '--memory'],
                ['--backend', 'scripted', '--memory', str(root / 'm.jsonl')],
                ['--backend', 'scripted', '--project', 'demo'],
                ['--backend', 'scripted', '--no-memory-reflection'],
                ['--backend', 'pi', '--memory'],
                ['--backend', 'pi', '--memory', str(root / 'm.jsonl')],
                ['--backend', 'pi', '--project', 'demo'],
                ['--backend', 'pi', '--no-memory-reflection'],
                ['--backend', 'live', '--project', '   '],
                ['--backend', 'live', '--memory', str(root)],
            ):
                with self.subTest(argv=argv), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as ctx:
                    cli_main(argv)
                self.assertNotEqual(ctx.exception.code, 0)

            # Bare --memory (no value) resolves to DEFAULT_MEMORY_PATH (runs/memory.jsonl)
            def planner_handler(req):
                if req['schema'] == 'project_plan':
                    return 200, _chat_reply({
                        'tasks': [{'id': 'app', 'description': 'Write app.py', 'depends_on': [], 'context_k': 32}],
                        'acceptance_criteria': [],
                    })
                if req['schema'] == 'final_review':
                    return 200, _chat_reply({'accepted': True, 'findings': []})
                return 400, {'error': f"unexpected {req['schema']}"}

            with mock_llm_server(planner_handler) as (planner_url, _), \
                    mock_llm_server(lambda _req: (200, _chat_reply({'approved': True, 'comments': []}))) as (worker_url, _):
                _write_fake_node(root, FAKE_NODE_MEMORY)
                brief_file = root / 'invoice-app.md'
                brief_file.write_text('Build app.py for invoices.\n', encoding='utf-8')
                out_dir = root / 'out'
                py_path = str(ROOT) + (os.pathsep + os.environ['PYTHONPATH'] if os.environ.get('PYTHONPATH') else '')
                proc = subprocess.run(
                    [
                        sys.executable, '-m', 'house', '--backend', 'live',
                        '--brief', str(brief_file),
                        '--check', f'{sys.executable} -c "import app"',
                        '--planner-url', planner_url, '--planner-model', 'mock-inkling',
                        '--pi-url', worker_url, '--pi-model', 'mock-nanbeige',
                        '--memory', '--no-memory-reflection', '--out', str(out_dir),
                    ],
                    cwd=root, capture_output=True, text=True, timeout=30,
                    env={**os.environ, 'PATH': str(root) + os.pathsep + os.environ['PATH'], 'PYTHONPATH': py_path},
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                expected_journal = root / DEFAULT_MEMORY_PATH
                self.assertTrue(expected_journal.is_file())
                report = json.loads((out_dir / 'report.json').read_text(encoding='utf-8'))
                self.assertEqual(report['memory_journal'], str(DEFAULT_MEMORY_PATH))
                reloaded = MemoryJournal(expected_journal)
                self.assertTrue(reloaded.events)
                self.assertTrue(all(ev.project == 'invoice-app' for ev in reloaded.events.values()))


if __name__ == '__main__':
    unittest.main()
