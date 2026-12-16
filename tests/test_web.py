from contextlib import contextmanager
from http.client import HTTPConnection
import json
from pathlib import Path
import shutil
import socket
from subprocess import CompletedProcess
from tempfile import TemporaryDirectory
import threading
import time
import unittest
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from house.memory import MemoryJournal
from house.roster import DEFAULT_ROSTER, load_roster
from house.web import create_server, parse_worker_step
from tests.helpers import free_port


@contextmanager
def running_web_server(root: Path, *, seed_roster: bool = True, repo_root: Path | None = None):
    runs_dir = root / 'runs'
    runs_dir.mkdir(parents=True, exist_ok=True)
    roster_path = root / 'config' / 'agents.json'
    roster_path.parent.mkdir(parents=True, exist_ok=True)
    if seed_roster:
        shutil.copy2(DEFAULT_ROSTER, roster_path)
    memory_path = runs_dir / 'memory.jsonl'
    projects_dir = root / 'briefs'
    projects_dir.mkdir(parents=True, exist_ok=True)
    (projects_dir / 'sample-proj.md').write_text('# Sample Project\n\nBuild a cool CLI.\n', encoding='utf-8')
    static_dir = root / 'static'
    static_dir.mkdir(parents=True, exist_ok=True)
    (static_dir / 'index.html').write_text('<!doctype html><html><body>Studio</body></html>', encoding='utf-8')
    (static_dir / 'app.js').write_text('console.log("ok");', encoding='utf-8')

    kwargs: dict = {
        'host': '127.0.0.1',
        'port': 0,
        'runs_dir': runs_dir,
        'roster_path': roster_path,
        'memory_path': memory_path,
        'projects_dir': projects_dir,
        'static_dir': static_dir,
    }
    if repo_root is not None:
        kwargs['repo_root'] = repo_root
    server = create_server(**kwargs)
    thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True)
    thread.start()
    host, port = server.server_address[:2]
    base_url = f'http://{host}:{port}'
    try:
        yield base_url, runs_dir, roster_path, memory_path, static_dir
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5.0)


def http_json(url: str, method: str = 'GET', payload: dict | None = None) -> tuple[int, dict]:
    data = json.dumps(payload).encode('utf-8') if payload is not None else None
    headers = {'Content-Type': 'application/json'} if data is not None else {}
    req = Request(url, data=data, headers=headers, method=method)
    try:
        with urlopen(req, timeout=5.0) as resp:
            return resp.status, json.loads(resp.read().decode('utf-8'))
    except HTTPError as err:
        body = json.loads(err.read().decode('utf-8'))
        err.close()
        return err.code, body


def _make_sample_run(runs_dir: Path, run_id: str, *, include_llm: bool = True, git_worktree_file: bool = False) -> Path:
    run_dir = runs_dir / run_id
    (run_dir / 'worker-logs').mkdir(parents=True, exist_ok=True)
    (run_dir / 'candidate' / 'src').mkdir(parents=True, exist_ok=True)
    (run_dir / 'candidate' / 'src' / 'app.py').write_text('def hello():\n    return "hi"\n', encoding='utf-8')
    if git_worktree_file:
        (run_dir / 'candidate' / '.git').write_text('gitdir: /tmp/mock-worktree\n', encoding='utf-8')
    else:
        (run_dir / 'candidate' / '.git').mkdir(parents=True, exist_ok=True)
        (run_dir / 'candidate' / '.git' / 'HEAD').write_text('ref: refs/heads/main\n', encoding='utf-8')

    events = [
        {'seq': 1, 'seconds': 0.01, 'type': 'phase_changed', 'data': {'phase': 'plan'}},
        {'seq': 2, 'seconds': 1.2, 'type': 'plan_created', 'agent_id': 'ewa-borsuk',
         'audience': ['ewa-borsuk', 'zaneta-zaba', 'tomek-wrobel'],
         'data': {'tasks': [{'id': 'T1', 'description': 'Write hello', 'depends_on': [], 'context_k': 4, 'owner': 'zaneta-zaba'}],
                  'acceptance_criteria': ['hello() returns hi']}},
        {'seq': 3, 'seconds': 2.0, 'type': 'task_started', 'agent_id': 'zaneta-zaba', 'task_id': 'T1', 'round': 1},
        {'seq': 4, 'seconds': 4.5, 'type': 'message_sent', 'agent_id': 'zaneta-zaba',
         'audience': ['zaneta-zaba', 'ewa-borsuk'], 'task_id': 'T1', 'round': 1,
         'data': {'id': 1, 'author': 'zaneta-zaba', 'to': 'ewa-borsuk', 'kind': 'chat', 'text': 'Working on T1', 'task_id': 'T1'}},
        {'seq': 5, 'seconds': 6.0, 'type': 'task_completed', 'agent_id': 'zaneta-zaba', 'task_id': 'T1', 'round': 1,
         'data': {'commit': 'abc1234'}},
        {'seq': 6, 'seconds': 7.5, 'type': 'final_reviewed', 'agent_id': 'tomek-wrobel',
         'audience': ['ewa-borsuk', 'zaneta-zaba', 'tomek-wrobel'], 'round': 1,
         'data': {'accepted': True, 'findings': []}},
        {'seq': 7, 'seconds': 8.0, 'type': 'run_finished',
         'audience': ['ewa-borsuk', 'zaneta-zaba', 'tomek-wrobel'],
         'data': {'status': 'accepted', 'success': True, 'rounds': 1, 'commit': 'abc1234',
                  'usage': {'prompt_tokens': 300, 'completion_tokens': 80, 'total_tokens': 380}}},
    ]
    (run_dir / 'events.jsonl').write_text('\n'.join(json.dumps(e) for e in events) + '\n', encoding='utf-8')

    worker_steps = [
        {'type': 'message_end', 'role': 'assistant', 'turn': 1, 'stop_reason': 'toolUse',
         'usage': {'input': 100, 'output': 25, 'totalTokens': 125},
         'content': [
             {'type': 'thinking', 'thinking': 'Let me create src/app.py cleanly.'},
             {'type': 'toolCall', 'id': 'tc1', 'name': 'write', 'arguments': {'path': 'src/app.py', 'content': 'def hello(): pass'}},
         ]},
        {'type': 'tool_execution_start', 'toolCallId': 'tc1', 'toolName': 'write', 'args': {'path': 'src/app.py'}},
        {'type': 'tool_execution_end', 'toolCallId': 'tc1', 'toolName': 'write', 'isError': False, 'durationMs': 4,
         'result': {'content': [{'type': 'text', 'text': 'Successfully wrote src/app.py'}]}},
        {'type': 'loop_redirect', 'turn': 2, 'turns_without_edit': 1},
        {'type': 'message_end', 'role': 'assistant', 'turn': 2, 'stop_reason': 'stop',
         'usage': {'input': 150, 'output': 35, 'totalTokens': 185},
         'content': [
             {'type': 'thinking', 'thinking': 'All verified.'},
             {'type': 'text', 'text': 'Implemented hello() in src/app.py.'},
         ]},
        {'type': 'result', 'success': True, 'task_id': 'T1', 'turns': 2, 'context_tokens': 185,
         'stop_reason': 'stop', 'loop_redirects': 1, 'handoff': None,
         'usage': {'prompt_tokens': 250, 'completion_tokens': 60, 'total_tokens': 310}},
    ]
    (run_dir / 'worker-logs' / 'worker-1.ndjson').write_text('\n'.join(json.dumps(s) for s in worker_steps) + '\n', encoding='utf-8')
    (run_dir / 'worker-logs' / 'worker-1.stderr.log').write_text('minor debug note\n', encoding='utf-8')
    (run_dir / 'worker-logs' / 'worker-1.meta.json').write_text(
        json.dumps({'attempt_id': 'worker-1', 'task_id': 'T1', 'agent_id': 'zaneta-zaba', 'started_at': 100.0}),
        encoding='utf-8',
    )

    if include_llm:
        llm_calls = [
            {'seq': 1, 'seconds': 1.1, 'phase': 'plan', 'agent_id': 'ewa-borsuk', 'model': 'inkling-2-mini',
             'schema': 'project_plan', 'messages': [{'role': 'system', 'content': 'Plan'}, {'role': 'user', 'content': 'Brief'}],
             'reasoning': 'Decompose into one clean task T1.', 'content': '{"tasks": []}',
             'parsed': {'tasks': [{'id': 'T1'}]}, 'finish_reason': 'stop',
             'usage': {'prompt_tokens': 50, 'completion_tokens': 20, 'total_tokens': 70}},
            {'seq': 2, 'seconds': 7.4, 'phase': 'review', 'agent_id': 'tomek-wrobel', 'model': 'inkling-2-mini',
             'schema': 'final_review', 'messages': [{'role': 'user', 'content': 'Diff'}],
             'reasoning': 'Tests pass and implementation matches spec.', 'content': '{"accepted": true, "findings": []}',
             'parsed': {'accepted': True, 'findings': []}, 'finish_reason': 'stop',
             'usage': {'prompt_tokens': 60, 'completion_tokens': 15, 'total_tokens': 75}},
        ]
        (run_dir / 'llm-calls.ndjson').write_text('\n'.join(json.dumps(c) for c in llm_calls) + '\n', encoding='utf-8')

    report = {
        'success': True,
        'status': 'accepted',
        'rounds': 1,
        'candidate': str(run_dir / 'candidate'),
        'commit': 'abc1234',
        'brief': 'Build hello app',
        'backend': 'live',
        'seconds': 8.1,
        'personas': True,
        'tasks': [{'id': 'T1', 'description': 'Write hello', 'depends_on': [], 'context_k': 4, 'owner': 'zaneta-zaba'}],
        'acceptance_criteria': ['hello() returns hi'],
        'usage': {'total': {'prompt_tokens': 360, 'completion_tokens': 95, 'total_tokens': 455}, 'by_phase': {}, 'by_agent': {}},
        'attempts': [{'task_id': 'T1', 'agent_id': 'zaneta-zaba', 'stdout': str(run_dir / 'worker-logs' / 'worker-1.ndjson'),
                      'stderr': str(run_dir / 'worker-logs' / 'worker-1.stderr.log'), 'status': 'completed', 'turns': 2,
                      'usage': {'prompt_tokens': 250, 'completion_tokens': 60, 'total_tokens': 310}}],
    }
    (run_dir / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
    return run_dir


class WebServerTests(unittest.TestCase):
    def test_system_metrics_and_unavailable_gpu(self):
        with TemporaryDirectory() as temp, running_web_server(Path(temp)) as (base_url, *_):
            proc = {
                'stat': 'cpu  100 10 70 200 20 5 5 0 25 0\ncpu0 0 0 0 0 0\n',
                'meminfo': (
                    'MemTotal: 1048576 kB\nMemAvailable: 524288 kB\n'
                    'SwapTotal: 262144 kB\nSwapFree: 131072 kB\n'
                ),
            }
            with mock.patch('house.web.system._read_proc', side_effect=proc.__getitem__), \
                    mock.patch('house.web.system.os.cpu_count', return_value=8), \
                    mock.patch('house.web.system.subprocess.run') as query:
                query.return_value = CompletedProcess([], 0, stdout=(
                    '0, NVIDIA RTX, 12288, 24576, 80\n1, NVIDIA RTX, [N/A], 8192, [N/A]\n'
                    '2, NVIDIA RTX, 0, 8192, 0\n'
                ))
                status, sample = http_json(f'{base_url}/api/system')
                self.assertEqual(status, 200)
                self.assertEqual(sample['cpu'], {'busy_ticks': 190, 'total_ticks': 410, 'logical_cores': 8})
                self.assertEqual(sample['ram'], {'used_bytes': 512 * 1024**2, 'total_bytes': 1024**3})
                self.assertEqual(sample['swap'], {'used_bytes': 128 * 1024**2, 'total_bytes': 256 * 1024**2})
                self.assertEqual(sample['gpus'], [
                    {'index': 0, 'name': 'NVIDIA RTX', 'utilization_percent': 80,
                     'vram': {'used_bytes': 12 * 1024**3, 'total_bytes': 24 * 1024**3}},
                    {'index': 1, 'name': 'NVIDIA RTX', 'utilization_percent': None, 'vram': None},
                    {'index': 2, 'name': 'NVIDIA RTX', 'utilization_percent': 0,
                     'vram': {'used_bytes': 0, 'total_bytes': 8 * 1024**3}},
                ])
                self.assertIsNone(sample['gpu_error'])
                query.side_effect = FileNotFoundError
                _, missing = http_json(f'{base_url}/api/system')
                self.assertEqual(missing['gpus'], [])
                self.assertIn('PATH', missing['gpu_error'])
                self.assertEqual(missing['ram'], sample['ram'])

    def test_roster_validate_and_atomic_save_and_api(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, _runs, roster_path, _mem, _static):
                status, data = http_json(f'{base_url}/api/roster')
                self.assertEqual(status, 200)
                self.assertEqual(len(data['profiles']), 6)

                # Invalid update (missing team_lead) returns 400 and preserves disk file
                bad_profiles = [p for p in data['profiles'] if p['role'] != 'team_lead']
                status_bad, err = http_json(f'{base_url}/api/roster', method='PUT', payload={'profiles': bad_profiles})
                self.assertEqual(status_bad, 400)
                self.assertIn('team_lead', err['error'])
                self.assertEqual(len(load_roster(roster_path).profiles), 6)

                # Valid update (add 7th colleague + update Michał) persists atomically
                updated = [dict(p) for p in data['profiles']]
                updated[0]['model'] = 'Nanbeige4.2-3B-Q8'
                updated.append({
                    'id': 'ania-nowak',
                    'name': 'Ania Nowak',
                    'role': 'worker',
                    'model': 'Nanbeige4.2-3B',
                    'specialties': ['testing'],
                    'persona_prompt': ['You write thorough regression tests.'],
                })
                status_ok, saved = http_json(f'{base_url}/api/roster', method='PUT', payload={'profiles': updated})
                self.assertEqual(status_ok, 200)
                self.assertEqual(len(saved['profiles']), 7)
                reloaded = load_roster(roster_path)
                self.assertEqual(reloaded.get('michal-taczka').model, 'Nanbeige4.2-3B-Q8')
                self.assertEqual(reloaded.get('ania-nowak').name, 'Ania Nowak')

    def test_runs_discovery_and_detail(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, runs_dir, _roster, _mem, _static):
                _make_sample_run(runs_dir, 'run-alpha', include_llm=True)
                _make_sample_run(runs_dir, 'compare-suite/with-personas', include_llm=False, git_worktree_file=True)

                st, runs_payload = http_json(f'{base_url}/api/runs')
                self.assertEqual(st, 200)
                ids = {r['id'] for r in runs_payload['runs']}
                self.assertIn('run-alpha', ids)
                self.assertIn('compare-suite/with-personas', ids)

                # Detail for nested compare arm without llm-calls.ndjson (and with worktree .git file skipped)
                st_cmp, detail_cmp = http_json(f'{base_url}/api/runs/compare-suite%2Fwith-personas')
                self.assertEqual(st_cmp, 200)
                self.assertEqual(detail_cmp['summary']['id'], 'compare-suite/with-personas')
                self.assertEqual(detail_cmp['llm_calls_count'], 0)
                self.assertEqual([f['path'] for f in detail_cmp['candidate_files']], ['src/app.py'])

                st_bogus, _ = http_json(f'{base_url}/api/runs/run-alpha/bogus')
                self.assertEqual(st_bogus, 404)
                st_extra, _ = http_json(f'{base_url}/api/runs/run-alpha/worker-logs/worker-1/extra')
                self.assertEqual(st_extra, 404)

    def test_llm_calls_and_agent_trace(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, runs_dir, _roster, _mem, _static):
                _make_sample_run(runs_dir, 'run-alpha', include_llm=True)
                _make_sample_run(runs_dir, 'compare-suite/with-personas', include_llm=False, git_worktree_file=True)

                st_llm0, llm0 = http_json(f'{base_url}/api/runs/compare-suite%2Fwith-personas/llm-calls')
                self.assertEqual(st_llm0, 200)
                self.assertEqual(llm0['calls'], [])

                st_llm, llm_list = http_json(f'{base_url}/api/runs/run-alpha/llm-calls?agent_id=ewa-borsuk')
                self.assertEqual(st_llm, 200)
                self.assertEqual(len(llm_list['calls']), 1)
                self.assertTrue(llm_list['calls'][0]['has_messages'])
                self.assertNotIn('messages', llm_list['calls'][0])
                self.assertEqual(llm_list['calls'][0]['reasoning'], 'Decompose into one clean task T1.')

                st_one, llm_detail = http_json(f'{base_url}/api/runs/run-alpha/llm-calls/1')
                self.assertEqual(st_one, 200)
                self.assertEqual(len(llm_detail['messages']), 2)

                st_tr, trace = http_json(f'{base_url}/api/runs/run-alpha/agent-trace/zaneta-zaba')
                self.assertEqual(st_tr, 200)
                self.assertEqual(len(trace['attempts']), 1)
                self.assertEqual(len(trace['attempts'][0]['steps']), 6)
                self.assertTrue(any(ev['type'] == 'message_sent' for ev in trace['events']))

    def test_worker_logs_and_step_parser(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, runs_dir, _roster, _mem, _static):
                _make_sample_run(runs_dir, 'run-alpha', include_llm=True)

                st_wl, wl = http_json(f'{base_url}/api/runs/run-alpha/worker-logs/worker-1')
                self.assertEqual(st_wl, 200)
                self.assertEqual(wl['attempt']['agent_id'], 'zaneta-zaba')
                self.assertEqual(wl['attempt']['stderr_tail'], 'minor debug note')
                steps = wl['steps']
                self.assertEqual(steps[0]['type'], 'assistant_turn')
                self.assertEqual(steps[0]['thinking'], 'Let me create src/app.py cleanly.')
                self.assertEqual(steps[0]['tool_calls'][0]['name'], 'write')
                self.assertEqual(steps[2]['type'], 'tool_end')
                self.assertEqual(steps[3]['type'], 'loop_redirect')
                self.assertEqual(steps[4]['text'], 'Implemented hello() in src/app.py.')
                self.assertTrue(all(2.0 <= s['seconds'] <= 6.0 for s in steps))

                big = parse_worker_step({'type': 'tool_execution_end', 'toolName': 'read', 'result': 'x' * 20000}, 0)
                self.assertTrue(big['truncated'])
                self.assertIn('...[truncated]', big['resultText'])

    def test_candidate_files_and_path_traversal(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, runs_dir, _roster, _mem, _static):
                _make_sample_run(runs_dir, 'run-alpha', include_llm=True)
                _make_sample_run(runs_dir, 'compare-suite/with-personas', include_llm=False, git_worktree_file=True)

                st_cf, cf = http_json(f'{base_url}/api/runs/run-alpha/candidate/file?path=src/app.py')
                self.assertEqual(st_cf, 200)
                self.assertIn('return "hi"', cf['content'])
                st_bad, _ = http_json(f'{base_url}/api/runs/run-alpha/candidate/file?path=../../etc/passwd')
                self.assertEqual(st_bad, 400)
                st_git, _ = http_json(f'{base_url}/api/runs/run-alpha/candidate/file?path=.git/HEAD')
                self.assertEqual(st_git, 400)
                st_git_file, _ = http_json(f'{base_url}/api/runs/compare-suite%2Fwith-personas/candidate/file?path=.git')
                self.assertEqual(st_git_file, 400)

    def test_memory_endpoint_and_replay_until(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, runs_dir, _roster, memory_path, _static):
                j = MemoryJournal(memory_path)
                e1 = j.record_event(run_id='r1', project='proj', event_type='message_sent',
                                    audience=('michal-taczka', 'zaneta-zaba'), author='michal-taczka',
                                    data={'to': 'zaneta-zaba', 'kind': 'question', 'text': 'Need schema?'})
                j.observe('zaneta-zaba', [e1.id], run_id='r1', project='proj')
                r1 = j.apply_updates('zaneta-zaba', [{
                    'event_ids': [e1.id], 'coworker': 'michal-taczka', 'kind': 'recollection',
                    'status': 'open', 'summary': 'Michal asked about schema.', 'technical_delta': 1, 'comfort_delta': 1,
                }], run_id='r1', project='proj')
                e2 = j.record_event(run_id='r2', project='proj', event_type='run_finished',
                                    audience=('michal-taczka', 'zaneta-zaba'), data={'status': 'accepted', 'success': True})
                j.observe('zaneta-zaba', [e2.id], run_id='r2', project='proj')
                j.apply_updates('zaneta-zaba', [{
                    'event_ids': [e2.id], 'coworker': 'michal-taczka', 'kind': 'pattern',
                    'status': 'resolved', 'summary': 'Reliable partner across 2 runs.', 'technical_delta': 1, 'comfort_delta': 0,
                }], run_id='r2', project='proj')

                # Also create second journal under runs/
                j2 = MemoryJournal(runs_dir / 'alt-memory.jsonl')
                j2.record_event(run_id='r9', project='alt', event_type='plan_created', audience=('ewa-borsuk',))

                st, mem = http_json(f'{base_url}/api/memory')
                self.assertEqual(st, 200)
                self.assertEqual(len(mem['available_journals']), 2)
                zz = mem['by_agent']['zaneta-zaba']
                self.assertEqual(zz['relationships'][0]['technical_score'], 2)
                self.assertEqual(zz['relationships'][0]['comfort_score'], 1)
                self.assertEqual(len(zz['relationships'][0]['patterns']), 1)

                # Replay until first update hides second update
                st_r, mem_r = http_json(f'{base_url}/api/memory?replay_until={r1[0].id}')
                self.assertEqual(st_r, 200)
                zz_r = mem_r['by_agent']['zaneta-zaba']
                self.assertEqual(zz_r['relationships'][0]['technical_score'], 1)
                self.assertEqual(zz_r['relationships'][0]['patterns'], [])
                self.assertEqual(zz_r['recollections'][0]['status'], 'open')

    def test_live_sse_streaming_and_last_event_id_resume(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, runs_dir, _roster, _mem, _static):
                run_dir = runs_dir / 'live-sse-test'
                (run_dir / 'worker-logs').mkdir(parents=True, exist_ok=True)
                (run_dir / 'events.jsonl').write_text(
                    json.dumps({'seq': 1, 'seconds': 0.01, 'type': 'phase_changed', 'data': {'phase': 'plan'}}) + '\n',
                    encoding='utf-8',
                )

                # Background writer appends partial + complete lines across all streams
                def writer():
                    time.sleep(0.15)
                    with (run_dir / 'llm-calls.ndjson').open('a', encoding='utf-8') as f:
                        f.write(json.dumps({
                            'seq': 1, 'seconds': 0.5, 'phase': 'plan', 'agent_id': 'ewa-borsuk',
                            'model': 'm', 'reasoning': 'Planning T1', 'content': '{}',
                        }) + '\n')
                    with (run_dir / 'worker-logs' / 'worker-1.meta.json').open('w', encoding='utf-8') as f:
                        json.dump({'attempt_id': 'worker-1', 'task_id': 'T1', 'agent_id': 'michal-taczka'}, f)
                    with (run_dir / 'worker-logs' / 'worker-1.ndjson').open('a', encoding='utf-8') as f:
                        f.write(json.dumps({
                            'type': 'message_end', 'turn': 1, 'stop_reason': 'stop',
                            'duration_ms': 1000, 'generation_tokens_per_second': 42.5,
                            'content': [{'type': 'thinking', 'thinking': 'Live thought'}, {'type': 'text', 'text': 'Done!'}],
                        }) + '\n')
                    time.sleep(0.15)
                    with (run_dir / 'events.jsonl').open('a', encoding='utf-8') as f:
                        f.write(json.dumps({
                            'seq': 2, 'seconds': 1.5, 'type': 'run_finished',
                            'audience': ['ewa-borsuk'], 'data': {'status': 'accepted', 'success': True, 'rounds': 1},
                        }) + '\n')
                    (run_dir / 'report.json').write_text(json.dumps({
                        'success': True, 'status': 'accepted', 'rounds': 1, 'backend': 'live',
                    }), encoding='utf-8')

                t = threading.Thread(target=writer, daemon=True)
                t.start()

                host, port = base_url.removeprefix('http://').split(':')
                conn = HTTPConnection(host, int(port), timeout=5.0)
                conn.request('GET', '/api/runs/live-sse-test/stream', headers={'Last-Event-ID': '1'})
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                self.assertIn('text/event-stream', resp.getheader('Content-Type', ''))

                received: list[tuple[str, dict]] = []
                cur_event = 'message'
                while True:
                    raw = resp.readline()
                    if not raw:
                        break
                    line = raw.decode('utf-8').rstrip('\r\n')
                    if line.startswith('event:'):
                        cur_event = line.split(':', 1)[1].strip()
                    elif line.startswith('data:'):
                        payload = json.loads(line.split(':', 1)[1].strip())
                        received.append((cur_event, payload))
                        if cur_event == 'run_complete':
                            break
                conn.close()
                t.join(timeout=5.0)

                event_names = [name for name, _ in received]
                self.assertIn('llm_call', event_names)
                self.assertIn('worker_step', event_names)
                self.assertIn('house_event', event_names)
                self.assertIn('run_complete', event_names)
                # Last-Event-ID=1 skipped seq=1 and delivered only seq=2
                house_seqs = [p['seq'] for name, p in received if name == 'house_event']
                self.assertEqual(house_seqs, [2])
                ws = next(p for name, p in received if name == 'worker_step')
                self.assertEqual(ws['agent_id'], 'michal-taczka')
                self.assertEqual(ws['step']['thinking'], 'Live thought')
                self.assertEqual(ws['step']['durationMs'], 1000)
                self.assertEqual(ws['step']['generationTokensPerSecond'], 42.5)

    def test_projects_servers_static_and_launch_scripted_run(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, runs_dir, _roster, _mem, _static):
                st_proj, proj = http_json(f'{base_url}/api/projects')
                self.assertEqual(st_proj, 200)
                self.assertEqual(proj['projects'][0]['id'], 'checkout')
                self.assertEqual(proj['projects'][1]['id'], 'sample-proj')
                self.assertEqual(proj['projects'][1]['path'], 'briefs/sample-proj.md')

                p1, p2 = free_port(), free_port()
                st_srv, srv = http_json(f'{base_url}/api/servers/status?pi_url=http://127.0.0.1:{p1}&planner_url=http://127.0.0.1:{p2}')
                self.assertEqual(st_srv, 200)
                self.assertFalse(srv['worker']['healthy'])
                self.assertFalse(srv['planner']['healthy'])

                # Launch a real scripted checkout run
                st_post, launched = http_json(f'{base_url}/api/runs', method='POST', payload={
                    'backend': 'scripted',
                    'run_name': 'demo-scripted',
                    'workers': 2,
                    'rounds': 2,
                })
                self.assertEqual(st_post, 201)
                run_id = launched['run_id']

                # Wait briefly for scripted run to finish
                deadline = time.monotonic() + 10.0
                while time.monotonic() < deadline:
                    _, health = http_json(f'{base_url}/api/health')
                    if health['active_run_id'] is None and (runs_dir / run_id / 'report.json').is_file():
                        break
                    time.sleep(0.1)

                st_det, det = http_json(f'{base_url}/api/runs/{run_id}')
                self.assertEqual(st_det, 200)
                self.assertTrue(det['summary']['success'])
                self.assertEqual(det['summary']['backend'], 'scripted')
                self.assertTrue(any(f['path'] == 'receipt.py' for f in det['candidate_files']))
                self.assertTrue(any('Project approved' in line for line in det['console_lines']))

                # Conflict 409 + Stop on long-running mocked subprocess
                fake_proc = mock.MagicMock()
                fake_proc.pid = 999999
                gate = threading.Event()
                fake_proc.poll.side_effect = lambda: 0 if gate.is_set() else None
                fake_proc.wait.side_effect = lambda timeout=None: (gate.wait(timeout=timeout or 2.0), 0)[1]

                with mock.patch('house.web.manager.subprocess.Popen', return_value=fake_proc), \
                     mock.patch('house.runtime.os.killpg', side_effect=lambda _pid, _sig: gate.set()) as mock_killpg:
                    st_a, launched_a = http_json(f'{base_url}/api/runs', method='POST', payload={
                        'backend': 'scripted', 'run_name': 'active-run',
                    })
                    self.assertEqual(st_a, 201)
                    st_b, err_b = http_json(f'{base_url}/api/runs', method='POST', payload={
                        'backend': 'scripted', 'run_name': 'second-run',
                    })
                    self.assertEqual(st_b, 409)
                    self.assertIn('already active', err_b['error'])

                    # Verify POST /stop on HTTP/1.1 keep-alive followed immediately by GET on same connection
                    (runs_dir / launched_a['run_id']).mkdir(parents=True, exist_ok=True)
                    (runs_dir / launched_a['run_id'] / 'events.jsonl').write_text(
                        json.dumps({'seq': 1, 'seconds': 0.1, 'type': 'phase_changed', 'data': {'phase': 'plan'}}) + '\n',
                        encoding='utf-8',
                    )
                    host, port = base_url.removeprefix('http://').split(':')
                    ka_conn = HTTPConnection(host, int(port), timeout=5.0)
                    ka_conn.request(
                        'POST',
                        f'/api/runs/{launched_a["run_id"]}/stop',
                        body=b'{}',
                        headers={'Content-Type': 'application/json', 'Content-Length': '2'},
                    )
                    resp_stop = ka_conn.getresponse()
                    self.assertEqual(resp_stop.status, 200)
                    stopped = json.loads(resp_stop.read().decode('utf-8'))
                    self.assertTrue(stopped['stopped'])
                    mock_killpg.assert_called()

                    ka_conn.request('GET', f'/api/runs/{launched_a["run_id"]}')
                    resp_det = ka_conn.getresponse()
                    self.assertEqual(resp_det.status, 200)
                    det_stopped = json.loads(resp_det.read().decode('utf-8'))
                    ka_conn.close()
                    self.assertEqual(det_stopped['summary']['status'], 'stopped')
                    self.assertFalse(det_stopped['is_live'])
                    self.assertTrue(any('[Duck Studio] Run stopped by user.' in ln for ln in det_stopped['console_lines']))

                # Crashed run without report.json + port_in_use probe detection
                crashed_dir = runs_dir / 'crashed-run'
                crashed_dir.mkdir(parents=True, exist_ok=True)
                (crashed_dir / 'events.jsonl').write_text(
                    json.dumps({'seq': 1, 'seconds': 0.1, 'type': 'phase_changed', 'data': {'phase': 'work'}}) + '\n',
                    encoding='utf-8',
                )
                (crashed_dir / 'console.log').write_text(
                    'Starting model server worker\n'
                    'house.servers.ServerError: Server nanbeige exited with status 1 during startup\n'
                    "0.00.086.298 E srv         start: couldn't bind HTTP server socket, hostname: 127.0.0.1, port: 8080\n",
                    encoding='utf-8',
                )
                st_cr, det_cr = http_json(f'{base_url}/api/runs/crashed-run')
                self.assertEqual(st_cr, 200)
                self.assertEqual(det_cr['summary']['status'], 'crashed')
                self.assertFalse(det_cr['summary']['success'])
                self.assertFalse(det_cr['is_live'])
                self.assertIn('Server nanbeige exited with status 1', det_cr['summary']['error'])
                self.assertIn("couldn't bind HTTP server socket", det_cr['summary']['error'])

                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as occupied:
                    occupied.bind(('127.0.0.1', 0))
                    occupied.listen(1)
                    busy_port = occupied.getsockname()[1]
                    planner_unused = free_port()
                    st_srv2, srv2 = http_json(
                        f'{base_url}/api/servers/status?pi_url=http://127.0.0.1:{busy_port}&planner_url=http://127.0.0.1:{planner_unused}'
                    )
                    self.assertEqual(st_srv2, 200)
                    self.assertFalse(srv2['worker']['healthy'])
                    self.assertTrue(srv2['worker']['port_in_use'])

                # Static serving + traversal block
                with urlopen(f'{base_url}/', timeout=5.0) as r:
                    self.assertEqual(r.status, 200)
                    self.assertIn(b'Studio', r.read())
                host, port = base_url.removeprefix('http://').split(':')
                conn = HTTPConnection(host, int(port), timeout=5.0)
                conn.request('GET', '/../secret.txt')
                r_bad = conn.getresponse()
                self.assertEqual(r_bad.status, 403)
                conn.close()

    def test_start_run_invalid_payload_does_not_create_managed_dir(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, runs_dir, _roster, _mem, _static):
                st_pi, err_pi = http_json(f'{base_url}/api/runs', method='POST', payload={
                    'backend': 'pi',
                    'run_name': 'bad-pi',
                    'pi_url': 'not-a-valid-url',
                })
                self.assertEqual(st_pi, 400)
                self.assertIn('error', err_pi)

                st_live, err_live = http_json(f'{base_url}/api/runs', method='POST', payload={
                    'backend': 'live',
                    'run_name': 'bad-live',
                    'workers': 0,
                })
                self.assertEqual(st_live, 400)
                self.assertIn('workers', err_live['error'])

                managed_dir = runs_dir / '.managed'
                self.assertEqual(list(managed_dir.iterdir()) if managed_dir.exists() else [], [])

    def test_memory_journal_traversal_and_fallback_assets_security(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            fallback_assets = root / 'web' / 'assets'
            fallback_assets.mkdir(parents=True)
            (fallback_assets / 'duck_voxels.json').write_text('{"voxels": []}', encoding='utf-8')
            (fallback_assets / 'builder.mjs').write_text('console.log("authoring script");', encoding='utf-8')

            with running_web_server(root, repo_root=root) as (base_url, *_):
                st_rel, _ = http_json(f'{base_url}/api/memory?journal=../../etc/passwd')
                self.assertEqual(st_rel, 400)
                st_abs, _ = http_json(f'{base_url}/api/memory?journal=/etc/passwd')
                self.assertEqual(st_abs, 400)

                with urlopen(f'{base_url}/assets/duck_voxels.json', timeout=5.0) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(json.loads(resp.read().decode('utf-8')), {'voxels': []})

                with self.assertRaises(HTTPError) as ctx:
                    urlopen(f'{base_url}/assets/builder.mjs', timeout=5.0)
                ctx.exception.close()
                self.assertEqual(ctx.exception.code, 404)

    def test_sse_composite_cursor_preserves_worker_counts_across_reconnect(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, runs_dir, _roster, _mem, _static):
                run_dir = runs_dir / 'sse-cursor-test'
                (run_dir / 'worker-logs').mkdir(parents=True, exist_ok=True)
                (run_dir / 'events.jsonl').write_text(
                    '\n'.join([
                        json.dumps({'seq': 1, 'seconds': 0.1, 'type': 'phase_changed', 'data': {'phase': 'work'}}),
                        json.dumps({'seq': 2, 'seconds': 1.0, 'type': 'run_finished',
                                    'data': {'status': 'accepted', 'success': True, 'rounds': 1}}),
                    ]) + '\n',
                    encoding='utf-8',
                )
                (run_dir / 'worker-logs' / 'worker-1.meta.json').write_text(
                    json.dumps({'attempt_id': 'worker-1', 'task_id': 'T1', 'agent_id': 'michal-taczka'}),
                    encoding='utf-8',
                )
                (run_dir / 'worker-logs' / 'worker-1.ndjson').write_text(
                    '\n'.join([
                        json.dumps({'type': 'message_end', 'turn': 1, 'stop_reason': 'stop', 'content': [{'type': 'text', 'text': 'W1'}]}),
                        json.dumps({'type': 'result', 'success': True, 'turns': 1}),
                    ]) + '\n',
                    encoding='utf-8',
                )
                (run_dir / 'worker-logs' / 'worker-2.meta.json').write_text(
                    json.dumps({'attempt_id': 'worker-2', 'task_id': 'T2', 'agent_id': 'zaneta-zaba'}),
                    encoding='utf-8',
                )
                (run_dir / 'worker-logs' / 'worker-2.ndjson').write_text(
                    json.dumps({'type': 'message_end', 'turn': 1, 'stop_reason': 'stop', 'content': [{'type': 'text', 'text': 'W2'}]}) + '\n',
                    encoding='utf-8',
                )
                (run_dir / 'report.json').write_text(
                    json.dumps({'success': True, 'status': 'accepted', 'rounds': 1, 'backend': 'live'}),
                    encoding='utf-8',
                )

                host, port = base_url.removeprefix('http://').split(':')
                conn = HTTPConnection(host, int(port), timeout=5.0)
                conn.request('GET', '/api/runs/sse-cursor-test/stream', headers={
                    'Last-Event-ID': 'ev=1|llm=0|con=0|w=worker-1:2',
                })
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)

                frames: list[tuple[str, str | None, dict]] = []
                cur_event = 'message'
                cur_id: str | None = None
                while True:
                    raw = resp.readline()
                    if not raw:
                        break
                    line = raw.decode('utf-8').rstrip('\r\n')
                    if line.startswith('id:'):
                        cur_id = line.split(':', 1)[1].strip()
                    elif line.startswith('event:'):
                        cur_event = line.split(':', 1)[1].strip()
                    elif line.startswith('data:'):
                        frames.append((cur_event, cur_id, json.loads(line.split(':', 1)[1].strip())))
                        if cur_event == 'run_complete':
                            break
                conn.close()

                worker_attempts = [p['attempt_id'] for ev, _, p in frames if ev == 'worker_step']
                self.assertEqual(worker_attempts, ['worker-2'])
                house_seqs = [p['seq'] for ev, _, p in frames if ev == 'house_event']
                self.assertEqual(house_seqs, [2])
                ids = [fid for _, fid, _ in frames if fid]
                self.assertTrue(any('w=worker-1:2,worker-2:1' in fid for fid in ids), ids)
                self.assertTrue(all('worker-1:2' in fid for fid in ids if 'w=' in fid), ids)

    def test_csrf_origin_host_and_content_type_guards(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            with running_web_server(root) as (base_url, runs_dir, _roster, _mem, _static):
                host, port = base_url.removeprefix('http://').split(':')

                def raw_request(method: str, path: str, body: bytes = b'', headers: dict[str, str] | None = None):
                    conn = HTTPConnection(host, int(port), timeout=5.0)
                    try:
                        conn.request(method, path, body=body, headers=headers or {})
                        resp = conn.getresponse()
                        data = json.loads(resp.read().decode('utf-8'))
                        return resp.status, data
                    finally:
                        conn.close()

                payload = json.dumps({'backend': 'scripted', 'run_name': 'blocked'}).encode('utf-8')
                json_headers = {'Content-Type': 'application/json'}

                # Cross-origin POST/PUT rejected with 403
                st, _ = raw_request('POST', '/api/runs', payload, {**json_headers, 'Origin': 'https://evil.example'})
                self.assertEqual(st, 403)
                st, _ = raw_request('POST', '/api/runs', payload, {**json_headers, 'Origin': 'null'})
                self.assertEqual(st, 403)
                st, _ = raw_request('PUT', '/api/roster', b'{"profiles":[]}', {**json_headers, 'Origin': 'http://127.0.0.1.evil.example'})
                self.assertEqual(st, 403)
                st, _ = raw_request('POST', '/api/runs/demo/stop', b'{}', {**json_headers, 'Sec-Fetch-Site': 'cross-site'})
                self.assertEqual(st, 403)

                # DNS rebinding Host header rejected on both GET and POST
                st, _ = raw_request('GET', '/api/health', headers={'Host': f'evil.example:{port}'})
                self.assertEqual(st, 403)
                st, _ = raw_request('POST', '/api/runs', payload, {**json_headers, 'Host': f'evil.example:{port}'})
                self.assertEqual(st, 403)

                # Simple non-preflighted Content-Type rejected with 415
                st, _ = raw_request('POST', '/api/runs', payload, {'Content-Type': 'text/plain'})
                self.assertEqual(st, 415)
                st, _ = raw_request('PUT', '/api/roster', b'{"profiles":[]}', {})
                self.assertEqual(st, 415)

                # No managed run was created by any blocked request
                managed_dir = runs_dir / '.managed'
                self.assertEqual(list(managed_dir.iterdir()) if managed_dir.exists() else [], [])

                # Valid loopback Origin + application/json with charset succeeds (fails only on invalid roster body)
                st, err = raw_request(
                    'PUT', '/api/roster', b'{"profiles":[]}',
                    {'Origin': 'http://localhost:5173', 'Content-Type': 'application/json; charset=utf-8'},
                )
                self.assertEqual(st, 400)
                self.assertIn('error', err)


if __name__ == '__main__':
    unittest.main()
