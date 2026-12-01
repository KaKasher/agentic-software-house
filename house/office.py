from contextlib import contextmanager
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
from urllib.parse import parse_qs, urlsplit


MESSAGE_KINDS = frozenset({'question', 'help', 'handoff', 'chat'})
_REPLY_KINDS = frozenset({'question', 'help'})
_MAX_TEXT_LEN = 2000
_MAX_BODY_BYTES = 65536


@dataclass(frozen=True)
class OfficeMessage:
    id: int
    author: str
    to: str
    audience: tuple[str, ...]
    kind: str
    text: str
    task_id: str | None = None

    def to_dict(self) -> dict:
        return {
            'id': self.id, 'author': self.author, 'to': self.to,
            'audience': list(self.audience), 'kind': self.kind,
            'text': self.text, 'task_id': self.task_id,
        }


class OfficeServer:
    def __init__(self, agent_ids: list[str] | tuple[str, ...] | set[str], *,
                 on_sent=None, on_observed=None, reply_fn=None,
                 max_replies_per_author: int = 2):
        raw_ids = list(agent_ids)
        if not raw_ids or any(not isinstance(a, str) or not a or a != a.strip() or a == 'team' for a in raw_ids):
            raise ValueError('agent_ids must be a non-empty collection of valid agent IDs')
        if max_replies_per_author < 0:
            raise ValueError('max_replies_per_author must be non-negative')
        self._agent_ids = frozenset(raw_ids)
        self._team_audience = tuple(sorted(self._agent_ids))
        self._on_sent, self._on_observed, self._reply_fn = on_sent, on_observed, reply_fn
        self._max_replies_per_author = max_replies_per_author
        self._lock = threading.Lock()
        self._busy: set[str] = set()
        self.messages: list[OfficeMessage] = []
        self._seen: dict[str, set[int]] = {agent_id: set() for agent_id in self._agent_ids}
        self._replies_for_author: dict[str, int] = {agent_id: 0 for agent_id in self._agent_ids}
        self._next_id = 1
        self._httpd: _OfficeHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.url: str | None = None

    def start(self) -> str:
        if self._httpd is not None and self.url is not None:
            return self.url
        httpd = _OfficeHTTPServer(('127.0.0.1', 0), _OfficeHandler)
        httpd.office = self
        thread = threading.Thread(
            target=httpd.serve_forever, kwargs={'poll_interval': 0.05},
            name='office-http', daemon=True,
        )
        thread.start()
        self._httpd, self._thread = httpd, thread
        self.url = f'http://127.0.0.1:{httpd.server_address[1]}'
        return self.url

    def stop(self) -> None:
        httpd, thread = self._httpd, self._thread
        self._httpd = self._thread = self.url = None
        if httpd is None:
            return
        httpd.shutdown()
        httpd.server_close()
        if thread is not None:
            thread.join(timeout=5.0)

    def __enter__(self) -> 'OfficeServer':
        self.start()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.stop()

    def _check_agent(self, agent_id: str, label: str = 'agent') -> None:
        if not isinstance(agent_id, str) or agent_id not in self._agent_ids:
            raise ValueError(f'Unknown {label}: {agent_id!r}')

    def set_busy(self, agent_id: str, busy: bool) -> None:
        self._check_agent(agent_id)
        with self._lock:
            self._busy.add(agent_id) if busy else self._busy.discard(agent_id)

    @contextmanager
    def busy(self, agent_id: str):
        self.set_busy(agent_id, True)
        try:
            yield
        finally:
            self.set_busy(agent_id, False)

    def _append_locked(self, author: str, to: str, audience: tuple[str, ...],
                       kind: str, text: str, task_id: str | None) -> OfficeMessage:
        msg = OfficeMessage(self._next_id, author, to, audience, kind, text, task_id)
        self._next_id += 1
        self.messages.append(msg)
        self._seen[author].add(msg.id)
        return msg

    def post(self, author: str, to: str, kind: str, text: str, *,
             task_id: str | None = None) -> tuple[OfficeMessage, OfficeMessage | None, list[OfficeMessage]]:
        self._check_agent(author, 'author')
        if not isinstance(to, str) or (to != 'team' and to not in self._agent_ids):
            raise ValueError(f'Unknown recipient: {to!r}')
        if not isinstance(kind, str) or kind not in MESSAGE_KINDS:
            raise ValueError(f'Invalid message kind: {kind!r}')
        if not isinstance(text, str) or not text.strip():
            raise ValueError('Message text must be a non-empty string')
        if task_id is not None and not isinstance(task_id, str):
            raise ValueError('task_id must be a string or null')
        clean_text = text.strip()[:_MAX_TEXT_LEN]
        clean_task = task_id.strip() or None if isinstance(task_id, str) else None
        audience = self._team_audience if to == 'team' else ((author, to) if to != author else (author,))

        should_reply, recent = False, []
        with self._lock:
            msg = self._append_locked(author, to, audience, kind, clean_text, clean_task)
            if (self._reply_fn and kind in _REPLY_KINDS and to != 'team'
                    and to != author and to not in self._busy
                    and self._replies_for_author[author] < self._max_replies_per_author):
                self._replies_for_author[author] += 1
                should_reply = True
                recent = [m for m in self.messages[:-1] if to in m.audience][-10:]

        if self._on_sent:
            self._on_sent(msg)

        reply: OfficeMessage | None = None
        if should_reply:
            try:
                raw_reply = self._reply_fn(to, msg, recent)
            except Exception:
                raw_reply = None
            reply_text = raw_reply.strip()[:_MAX_TEXT_LEN] if isinstance(raw_reply, str) else ''
            observed_by_to = False
            with self._lock:
                if reply_text:
                    observed_by_to = msg.id not in self._seen[to]
                    self._seen[to].add(msg.id)
                    reply = self._append_locked(to, author, (to, author), 'chat', reply_text, clean_task)
                    self._seen[author].add(reply.id)
                else:
                    self._replies_for_author[author] -= 1
            if reply is not None:
                if observed_by_to and self._on_observed:
                    self._on_observed(to, [msg])
                if self._on_sent:
                    self._on_sent(reply)
                if self._on_observed:
                    self._on_observed(author, [reply])

        return msg, reply, self.read_unread(author)

    def read_unread(self, agent_id: str) -> list[OfficeMessage]:
        self._check_agent(agent_id)
        with self._lock:
            seen = self._seen[agent_id]
            unread = [
                msg for msg in self.messages
                if agent_id in msg.audience and msg.author != agent_id and msg.id not in seen
            ]
            seen.update(msg.id for msg in unread)
        if unread and self._on_observed:
            self._on_observed(agent_id, unread)
        return unread


class _OfficeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True


class _OfficeHandler(BaseHTTPRequestHandler):
    def log_message(self, _format, *args):
        pass

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError as error:
            raise ValueError('Invalid Content-Length') from error
        if not 0 <= length <= _MAX_BODY_BYTES:
            raise ValueError('Request body size out of range')
        try:
            payload = json.loads(self.rfile.read(length).decode('utf-8'))
        except (UnicodeDecodeError, ValueError) as error:
            raise ValueError('Malformed JSON body') from error
        if not isinstance(payload, dict):
            raise ValueError('Request body must be a JSON object')
        return payload

    def do_GET(self) -> None:
        parts = urlsplit(self.path)
        if parts.path != '/messages':
            return self._send_json(404, {'error': 'Not found'})
        agents = parse_qs(parts.query, keep_blank_values=True).get('agent')
        if not agents or len(agents) != 1 or not agents[0]:
            return self._send_json(400, {'error': 'Missing agent query parameter'})
        try:
            messages = self.server.office.read_unread(agents[0])
        except ValueError as error:
            return self._send_json(400, {'error': str(error)})
        self._send_json(200, {'messages': [msg.to_dict() for msg in messages]})

    def do_POST(self) -> None:
        if urlsplit(self.path).path != '/messages':
            return self._send_json(404, {'error': 'Not found'})
        try:
            payload = self._read_json()
            msg, reply, unread = self.server.office.post(
                payload.get('author'), payload.get('to'), payload.get('kind'),
                payload.get('text'), task_id=payload.get('task_id'),
            )
        except ValueError as error:
            return self._send_json(400, {'error': str(error)})
        self._send_json(200, {
            'message': msg.to_dict(),
            'reply': reply.to_dict() if reply is not None else None,
            'unread': [item.to_dict() for item in unread],
        })
