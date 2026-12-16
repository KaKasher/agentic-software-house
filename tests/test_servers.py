import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from textwrap import dedent
import time
import unittest
import urllib.request

from house.servers import (
    ServerError,
    ServerManager,
    ServerSpec,
    inkling_spec,
    is_loopback_port_available,
    nanbeige_spec,
    pick_available_loopback_port,
)
from tests.helpers import free_port as _free_port


FAKE_SERVER = dedent('''\
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import json
    import os
    from pathlib import Path
    import signal
    import sys
    import time

    mode, port, name, fail_503 = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4])
    events_path = Path(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5] else None

    def record(event):
        if events_path is not None:
            with events_path.open('a', encoding='utf-8') as log:
                log.write(json.dumps({'event': event, 'name': name, 'pid': os.getpid()}) + '\\n')

    if mode == 'crash':
        print('CUDA out of memory: failed to allocate KV cache', file=sys.stderr, flush=True)
        sys.exit(1)

    if mode == 'hang':
        if os.environ.get('IGNORE_SIGTERM') == '1':
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
        record('start')
        print('still loading weights...', file=sys.stderr, flush=True)
        time.sleep(60)
        sys.exit(0)

    def handle_term(_signum, _frame):
        record('stop')
        os._exit(0)

    signal.signal(signal.SIGTERM, handle_term)

    class ReusableHTTPServer(HTTPServer):
        allow_reuse_address = True

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *args):
            pass

        def do_GET(self):
            if self.path == '/health':
                self.server.health_calls += 1
                status = 503 if self.server.health_calls <= fail_503 else 200
                body = json.dumps({'status': 'loading' if status == 503 else 'ok'}).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == '/info':
                body = json.dumps({
                    'name': name, 'pid': os.getpid(),
                    'health_calls': self.server.health_calls,
                    'custom_env': os.environ.get('CUSTOM_VAR'),
                }).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_error(404)

    server = ReusableHTTPServer(('127.0.0.1', port), Handler)
    server.health_calls = 0
    record('start')
    print(f'server {name} listening on {port}', flush=True)
    server.serve_forever()
''')


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def _get_json(url: str) -> dict:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=2.0) as response:
        return json.loads(response.read().decode('utf-8'))


def _read_events(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line]


class ServerManagerTests(unittest.TestCase):
    def _make_spec(self, root: Path, name: str, *, mode: str = 'serve', fail_503: int = 0,
                   port: int | None = None, events: Path | None = None,
                   health_timeout: float = 5.0, stop_timeout: float = 2.0,
                   env: dict[str, str] | None = None, url_suffix: str = '') -> ServerSpec:
        script = root / 'fake_server.py'
        if not script.exists():
            script.write_text(FAKE_SERVER, encoding='utf-8')
        port = port or _free_port()
        cmd = (sys.executable, str(script), mode, str(port), name, str(fail_503),
               str(events) if events is not None else '')
        return ServerSpec(
            name=name, command=cmd, base_url=f'http://127.0.0.1:{port}{url_suffix}',
            model=f'{name}-model', env=env, cwd=root,
            health_timeout=health_timeout, stop_timeout=stop_timeout,
        )

    def test_warmup_503_then_200_and_idempotent_ensure(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            spec = self._make_spec(
                root, 'worker', fail_503=2, env={'CUSTOM_VAR': 'hello'}, url_suffix='/v1',
            )
            messages = []
            with ServerManager({'worker': spec}, root / 'logs', emit=messages.append,
                               poll_interval=0.03) as manager:
                started = manager.ensure('worker')
                self.assertEqual(started, spec)
                self.assertEqual(manager.active, 'worker')
                pid = manager.transitions[-1]['pid']
                info = _get_json(f'http://127.0.0.1:{spec.base_url.split(":")[2].split("/")[0]}/info')
                self.assertEqual(info['pid'], pid)
                self.assertEqual(info['health_calls'], 3)
                self.assertEqual(info['custom_env'], 'hello')

                again = manager.ensure('worker')
                self.assertEqual(again, spec)
                self.assertEqual(len(manager.transitions), 1)
                info2 = _get_json(f'http://127.0.0.1:{spec.base_url.split(":")[2].split("/")[0]}/info')
                self.assertEqual(info2['pid'], pid)
                self.assertEqual(info2['health_calls'], 3)

                with self.assertRaises(KeyError):
                    manager.ensure('missing')
                self.assertEqual(manager.active, 'worker')
            self.assertIsNone(manager.active)
            self.assertFalse(_pid_alive(pid))

    def test_phase_handoff_stops_old_server_before_starting_next(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            events_path = root / 'events.jsonl'
            port_a = _free_port()
            port_b = _free_port()
            while port_b == port_a:
                port_b = _free_port()
            specs = {
                'inkling': self._make_spec(root, 'inkling', port=port_a, events=events_path),
                'worker': self._make_spec(root, 'worker', port=port_b, events=events_path),
            }
            with ServerManager(specs, root / 'logs', emit=lambda _: None,
                               poll_interval=0.03) as manager:
                manager.ensure('inkling')
                pid1 = manager.transitions[-1]['pid']
                self.assertTrue(_pid_alive(pid1))

                manager.ensure('worker')
                pid2 = manager.transitions[-1]['pid']
                self.assertEqual(manager.active, 'worker')
                self.assertNotEqual(pid1, pid2)
                self.assertFalse(_pid_alive(pid1))
                self.assertTrue(_pid_alive(pid2))

                manager.ensure('inkling')
                pid3 = manager.transitions[-1]['pid']
                self.assertEqual(manager.active, 'inkling')
                self.assertNotIn(pid3, (pid1, pid2))
                self.assertFalse(_pid_alive(pid2))
                self.assertTrue(_pid_alive(pid3))

                self.assertEqual(manager.transitions, [
                    {'action': 'start', 'name': 'inkling', 'pid': pid1},
                    {'action': 'stop', 'name': 'inkling', 'pid': pid1},
                    {'action': 'start', 'name': 'worker', 'pid': pid2},
                    {'action': 'stop', 'name': 'worker', 'pid': pid2},
                    {'action': 'start', 'name': 'inkling', 'pid': pid3},
                ])
            self.assertFalse(_pid_alive(pid3))
            self.assertEqual(manager.transitions[-1],
                             {'action': 'stop', 'name': 'inkling', 'pid': pid3})
            recorded = [(e['event'], e['name'], e['pid']) for e in _read_events(events_path)]
            self.assertEqual(recorded, [
                ('start', 'inkling', pid1),
                ('stop', 'inkling', pid1),
                ('start', 'worker', pid2),
                ('stop', 'worker', pid2),
                ('start', 'inkling', pid3),
                ('stop', 'inkling', pid3),
            ])

    def test_immediate_crash_fails_fast_with_log_tail(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            spec = self._make_spec(root, 'crash', mode='crash', health_timeout=10.0)
            manager = ServerManager({'crash': spec}, root / 'logs', emit=lambda _: None,
                                    poll_interval=0.05)
            started = time.monotonic()
            with self.assertRaises(ServerError) as ctx:
                manager.ensure('crash')
            elapsed = time.monotonic() - started
            self.assertLess(elapsed, 2.0)
            self.assertIn('exited with status 1', str(ctx.exception))
            self.assertIn('CUDA out of memory', str(ctx.exception))
            self.assertIsNone(manager.active)
            self.assertTrue((root / 'logs/crash.server.log').is_file())

    def test_health_timeout_raises_and_kills_hung_process(self):
        for ignore_sigterm in (False, True):
            with self.subTest(ignore_sigterm=ignore_sigterm), TemporaryDirectory() as temp:
                root = Path(temp)
                events_path = root / 'events.jsonl'
                env = {'IGNORE_SIGTERM': '1'} if ignore_sigterm else None
                spec = self._make_spec(
                    root, 'hang', mode='hang', events=events_path,
                    health_timeout=0.45, stop_timeout=0.15, env=env,
                )
                manager = ServerManager({'hang': spec}, root / 'logs', emit=lambda _: None,
                                        poll_interval=0.05)
                with self.assertRaises(ServerError) as ctx:
                    manager.ensure('hang')
                self.assertIn('did not become healthy', str(ctx.exception))
                self.assertIn('still loading weights...', str(ctx.exception))
                self.assertIsNone(manager.active)
                events = _read_events(events_path)
                self.assertEqual(len(events), 1)
                self.assertFalse(_pid_alive(events[0]['pid']))

    def test_context_manager_stops_server_on_exception(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            spec = self._make_spec(root, 'worker')
            pid = None
            with self.assertRaisesRegex(RuntimeError, 'boom'):
                with ServerManager({'worker': spec}, root / 'logs', emit=lambda _: None,
                                   poll_interval=0.03) as manager:
                    manager.ensure('worker')
                    pid = manager.transitions[-1]['pid']
                    self.assertTrue(_pid_alive(pid))
                    raise RuntimeError('boom')
            self.assertIsNotNone(pid)
            self.assertIsNone(manager.active)
            self.assertFalse(_pid_alive(pid))
            self.assertEqual(manager.transitions[-1],
                             {'action': 'stop', 'name': 'worker', 'pid': pid})

    def test_preset_specs(self):
        root = Path('/repo/root')
        nb = nanbeige_spec(root)
        self.assertEqual(nb.name, 'nanbeige')
        self.assertEqual(nb.base_url, 'http://127.0.0.1:8080')
        self.assertEqual(nb.health_url(), 'http://127.0.0.1:8080/health')
        self.assertEqual(nb.model, 'Nanbeige4.2-3B')
        self.assertEqual(nb.cwd, root)
        self.assertEqual(nb.command, (
            '/repo/root/.tools/llama-b12110/llama-b12110/llama-server',
            '-m', '/repo/root/models/nanbeige/Nanbeige4.2-3B-Q4_K_M.gguf',
            '--alias', 'Nanbeige4.2-3B', '--host', '127.0.0.1', '--port', '8080',
            '-ngl', '99', '-c', '32768', '-np', '1', '-no-kvu', '-fa', 'on',
            '--reasoning-budget', '1024', '--fit', 'off',
        ))
        nb_ld = nb.env['LD_LIBRARY_PATH'].split(':')
        self.assertEqual(nb_ld[:2], [
            '/repo/root/.tools/llama-b12110/llama-b12110',
            '/repo/root/.tools/llama-b12110/cudart-llama-b12110-bin-ubuntu-cuda-12.8-x64',
        ])

        nb_multi = nanbeige_spec(root, port=8090, workers=4, context_per_slot=65536)
        self.assertEqual(nb_multi.base_url, 'http://127.0.0.1:8090')
        self.assertEqual(nb_multi.command, (
            '/repo/root/.tools/llama-b12110/llama-b12110/llama-server',
            '-m', '/repo/root/models/nanbeige/Nanbeige4.2-3B-Q4_K_M.gguf',
            '--alias', 'Nanbeige4.2-3B', '--host', '127.0.0.1', '--port', '8090',
            '-ngl', '99', '-c', '262144', '-np', '4', '-no-kvu', '-fa', 'on',
            '-ctk', 'q4_0', '-ctv', 'q4_0', '--reasoning-budget', '1024', '--fit', 'off',
        ))

        nb_custom_kv = nanbeige_spec(root, kv_quant='q8_0')
        self.assertIn('-ctk', nb_custom_kv.command)
        self.assertIn('q8_0', nb_custom_kv.command)

        no_thinking = nanbeige_spec(root, workers=2, kv_quant='q8_0', disable_thinking=True)
        command = no_thinking.command
        self.assertEqual(command[command.index('-c') + 1], '65536')
        self.assertEqual(command[command.index('-np') + 1], '2')
        self.assertEqual(command[command.index('-ctk') + 1], 'q8_0')
        self.assertEqual(command[command.index('-ctv') + 1], 'q8_0')
        self.assertEqual(command[command.index('--chat-template-kwargs') + 1], '{"enable_thinking":false}')
        self.assertIn('--no-reasoning-preserve', command)
        self.assertNotIn('--reasoning-budget', command)

        ink = inkling_spec(root)
        self.assertEqual(ink.name, 'inkling')
        self.assertEqual(ink.base_url, 'http://127.0.0.1:8082')
        self.assertEqual(ink.health_url(), 'http://127.0.0.1:8082/health')
        self.assertEqual(ink.model, 'inkling-2-mini')
        self.assertEqual(ink.command, (
            '/repo/root/.tools/llama-unsloth-b12588/llama-server',
            '-m', '/repo/root/models/inkling/Inkling-2-Mini-UD-Q4_K_XL.gguf',
            '--model-draft', '/repo/root/models/inkling/dspark-Inkling-2-Mini-Q8_0.gguf',
            '--spec-type', 'draft-dspark', '--spec-draft-n-max', '3', '--n-gpu-layers-draft', '99',
            '--jinja', '-ngl', '99', '-c', '32768', '-np', '1',
            '-fa', 'on', '-ctk', 'f16', '-ctv', 'f16', '--fit', 'off',
            '--temp', '1.0', '--top-p', '1.0', '--top-k', '0', '--min-p', '0.0',
            '--reasoning-budget', '1536',
            '--host', '127.0.0.1', '--port', '8082', '--alias', 'inkling-2-mini',
        ))
        ink_ld = ink.env['LD_LIBRARY_PATH'].split(':')
        self.assertEqual(ink_ld[:2], [
            '/repo/root/.tools/llama-unsloth-b12588',
            '/repo/root/.tools/llama-b12110/cudart-llama-b12110-bin-ubuntu-cuda-12.8-x64',
        ])

        ink_plain = inkling_spec(root, port=8085, context=65536, dspark=False,
                                 kv_cache='q8_0', model_alias='inkling-custom')
        self.assertEqual(ink_plain.base_url, 'http://127.0.0.1:8085')
        self.assertNotIn('--model-draft', ink_plain.command)
        self.assertIn('-c', ink_plain.command)
        self.assertEqual(ink_plain.command[ink_plain.command.index('-c') + 1], '65536')
        self.assertEqual(ink_plain.command[ink_plain.command.index('-ctk') + 1], 'q8_0')
        self.assertEqual(ink_plain.command[ink_plain.command.index('--alias') + 1], 'inkling-custom')

        v1_spec = ServerSpec('s', ('echo',), 'http://127.0.0.1:9000/v1', 'm')
        self.assertEqual(v1_spec.health_url(), 'http://127.0.0.1:9000/health')

    def test_loopback_port_availability_and_fallback(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as occupied:
            occupied.bind(('127.0.0.1', 0))
            occupied.listen(1)
            busy_port = int(occupied.getsockname()[1])
            self.assertFalse(is_loopback_port_available(busy_port))
            fallback = pick_available_loopback_port(busy_port)
            self.assertNotEqual(fallback, busy_port)
            self.assertTrue(is_loopback_port_available(fallback))

        # After closing, another free port should be chosen when excluded
        free_port = _free_port()
        self.assertTrue(is_loopback_port_available(free_port))
        self.assertEqual(pick_available_loopback_port(free_port), free_port)
        excluded_pick = pick_available_loopback_port(free_port, exclude={free_port})
        self.assertNotEqual(excluded_pick, free_port)
        self.assertTrue(is_loopback_port_available(excluded_pick))

    def test_sigterm_unwinds_server_manager_without_orphaning_child(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            events_path = root / 'events.jsonl'
            spec = self._make_spec(root, 'worker', events=events_path)
            driver = root / 'sigterm_driver.py'
            driver.write_text(
                dedent('''\
                    from contextlib import ExitStack
                    from pathlib import Path
                    import sys
                    import time

                    from house.__main__ import _install_sigterm_handler
                    from house.servers import ServerManager, ServerSpec

                    script, port, name, events = sys.argv[1], int(sys.argv[2]), sys.argv[3], Path(sys.argv[4])
                    spec = ServerSpec(
                        name=name,
                        command=(sys.executable, script, 'serve', str(port), name, '0', str(events)),
                        base_url=f'http://127.0.0.1:{port}',
                        model=f'{name}-model',
                        cwd=Path(script).parent,
                        health_timeout=5.0,
                        stop_timeout=2.0,
                    )
                    with ExitStack() as stack:
                        _install_sigterm_handler(stack)
                        mgr = stack.enter_context(ServerManager({'worker': spec}, Path(script).parent / 'logs', emit=lambda _: None, poll_interval=0.03))
                        mgr.ensure('worker')
                        while True:
                            time.sleep(0.2)
                '''),
                encoding='utf-8',
            )
            port = _free_port()
            repo_root = Path(__file__).resolve().parents[1]
            env = {
                **os.environ,
                'PYTHONPATH': f'{repo_root}{os.pathsep}{os.environ["PYTHONPATH"]}' if os.environ.get('PYTHONPATH') else str(repo_root),
            }
            proc = subprocess.Popen(
                [sys.executable, str(driver), str(root / 'fake_server.py'), str(port), 'worker', str(events_path)],
                cwd=repo_root,
                env=env,
            )
            try:
                deadline = time.monotonic() + 5.0
                started_events = []
                while time.monotonic() < deadline:
                    started_events = _read_events(events_path)
                    if started_events or proc.poll() is not None:
                        break
                    time.sleep(0.05)
                self.assertEqual(len(started_events), 1)
                child_pid = started_events[0]['pid']
                self.assertTrue(_pid_alive(child_pid))

                proc.send_signal(signal.SIGTERM)
                rc = proc.wait(timeout=5.0)
                self.assertEqual(rc, 128 + signal.SIGTERM)

                stop_deadline = time.monotonic() + 2.0
                while time.monotonic() < stop_deadline and _pid_alive(child_pid):
                    time.sleep(0.05)
                self.assertFalse(_pid_alive(child_pid))
                events = _read_events(events_path)
                self.assertEqual([(e['event'], e['pid']) for e in events], [('start', child_pid), ('stop', child_pid)])
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=2.0)

    def test_sigterm_aborts_active_worker_thread_and_stops_managed_server(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            events_path = root / 'events.jsonl'
            _ = self._make_spec(root, 'worker', events=events_path)
            driver = root / 'sigterm_worker_driver.py'
            worker_pid_file = root / 'worker.pid'
            driver.write_text(
                dedent('''\
                    from concurrent.futures import ThreadPoolExecutor
                    from contextlib import ExitStack
                    from pathlib import Path
                    import signal
                    import subprocess
                    import sys
                    import threading
                    import time

                    from house.__main__ import _install_sigterm_handler
                    from house.pi import PiConfig, PiRunner
                    from house.servers import ServerManager, ServerSpec

                    root = Path(sys.argv[1])
                    port = int(sys.argv[2])
                    events = Path(sys.argv[3])
                    worker_pid_file = Path(sys.argv[4])

                    spec = ServerSpec(
                        name='worker',
                        command=(sys.executable, str(root / 'fake_server.py'), 'serve', str(port), 'worker', '0', str(events)),
                        base_url=f'http://127.0.0.1:{port}',
                        model='worker-model',
                        cwd=root,
                        health_timeout=5.0,
                        stop_timeout=2.0,
                    )

                    # Replace fake Pi worker command via monkeypatch of _run_worker using a session-isolated sleeping process
                    runner = PiRunner(PiConfig(f'http://127.0.0.1:{port}', 'm', 4096, 512), root / 'out', resume=False)
                    orig_Popen = subprocess.Popen

                    def fake_popen(cmd, **kwargs):
                        if cmd and cmd[0] == 'node':
                            cmd = [sys.executable, '-c', 'import signal, time; signal.signal(signal.SIGTERM, lambda s, f: exit(0)); time.sleep(60)']
                        p = orig_Popen(cmd, **kwargs)
                        if '-c' in cmd:
                            worker_pid_file.write_text(str(p.pid), encoding='utf-8')
                        return p

                    class DummyTask:
                        id = 'T1'
                        description = 'desc'

                    with ExitStack() as stack:
                        _install_sigterm_handler(stack)
                        mgr = stack.enter_context(ServerManager({'worker': spec}, root / 'logs', emit=lambda _: None, poll_interval=0.03))
                        mgr.ensure('worker')
                        subprocess.Popen = fake_popen
                        pool = ThreadPoolExecutor(max_workers=1)
                        try:
                            fut = pool.submit(runner.run, DummyTask(), root, [])
                            fut.result()
                        except BaseException:
                            runner.abort()
                            pool.shutdown(wait=True, cancel_futures=True)
                            raise
                '''),
                encoding='utf-8',
            )
            port = _free_port()
            repo_root = Path(__file__).resolve().parents[1]
            env = {
                **os.environ,
                'PYTHONPATH': f'{repo_root}{os.pathsep}{os.environ["PYTHONPATH"]}' if os.environ.get('PYTHONPATH') else str(repo_root),
            }
            proc = subprocess.Popen(
                [sys.executable, str(driver), str(root), str(port), str(events_path), str(worker_pid_file)],
                cwd=repo_root,
                env=env,
            )
            try:
                deadline = time.monotonic() + 5.0
                started_events = []
                while time.monotonic() < deadline:
                    started_events = _read_events(events_path)
                    if started_events and worker_pid_file.is_file():
                        break
                    if proc.poll() is not None:
                        break
                    time.sleep(0.05)
                self.assertEqual(len(started_events), 1)
                self.assertTrue(worker_pid_file.is_file())
                server_pid = started_events[0]['pid']
                worker_pid = int(worker_pid_file.read_text(encoding='utf-8').strip())
                self.assertTrue(_pid_alive(server_pid))
                self.assertTrue(_pid_alive(worker_pid))

                proc.send_signal(signal.SIGTERM)
                rc = proc.wait(timeout=4.0)
                self.assertEqual(rc, 128 + signal.SIGTERM)

                stop_deadline = time.monotonic() + 2.0
                while time.monotonic() < stop_deadline and (_pid_alive(server_pid) or _pid_alive(worker_pid)):
                    time.sleep(0.05)
                self.assertFalse(_pid_alive(worker_pid))
                self.assertFalse(_pid_alive(server_pid))
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=2.0)


if __name__ == '__main__':
    unittest.main()
