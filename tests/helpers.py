from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import socket
import sys
import threading

ROOT = Path(__file__).resolve().parents[1]


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def write_fake_node(directory: Path, body: str) -> Path:
    node = directory / 'node'
    real_node = shutil.which('node')
    probe_passthrough = (
        'import os as _probe_os, sys as _probe_sys\n'
        'if len(_probe_sys.argv) > 1 and _probe_sys.argv[1].endswith("/probe-environment.mjs"):\n'
        f'    _probe_os.execv({real_node!r}, [{real_node!r}, *_probe_sys.argv[1:]])\n'
        if real_node else ''
    )
    node.write_text(f'#!{sys.executable}\n{probe_passthrough}{body}', encoding='utf-8')
    node.chmod(0o755)
    return node


def chat_reply(obj: dict, usage: dict | None = None, reasoning: str | None = None) -> dict:
    message = {'role': 'assistant', 'content': json.dumps(obj)}
    if reasoning is not None:
        message['reasoning_content'] = reasoning
    payload = {'choices': [{'finish_reason': 'stop', 'message': message}]}
    if usage is not None:
        payload['usage'] = usage
    return payload


def text_reply(text: str, usage: dict | None = None, reasoning: str | None = None) -> dict:
    message = {'role': 'assistant', 'content': text}
    if reasoning is not None:
        message['reasoning_content'] = reasoning
    payload = {'choices': [{'finish_reason': 'stop', 'message': message}]}
    if usage is not None:
        payload['usage'] = usage
    return payload


@contextmanager
def mock_json_server(handler_fn):
    captured = []
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get('Content-Length', 0))
            body = json.loads(self.rfile.read(length).decode('utf-8'))
            schema_name = body.get('response_format', {}).get('json_schema', {}).get('name')
            with lock:
                index = len(captured)
                req = {
                    'index': index,
                    'path': self.path,
                    'schema': schema_name,
                    'headers': dict(self.headers.items()),
                    'body': body,
                }
                captured.append(req)
                status, payload = handler_fn(req)
            raw = payload if isinstance(payload, bytes) else json.dumps(payload).encode('utf-8')
            try:
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except OSError:
                pass

        def log_message(self, _format, *args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}', captured
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5.0)
