import json
import os
from pathlib import Path
import socket
import sys
from tempfile import TemporaryDirectory
from textwrap import dedent
import time
import unittest
import urllib.request

from house.servers import ServerError, ServerManager, ServerSpec, inkling_spec, nanbeige_spec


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


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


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


if __name__ == '__main__':
    unittest.main()
