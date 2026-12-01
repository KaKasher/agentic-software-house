from dataclasses import dataclass
from http.client import HTTPException
import json
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


class LLMError(Exception):
    pass


@dataclass(frozen=True)
class Endpoint:
    base_url: str
    model: str
    context_window: int = 32768
    max_tokens: int = 2048
    timeout: float = 180.0


def normalize_base_url(value: str) -> str:
    if not isinstance(value, str) or not value or any(ch.isspace() for ch in value):
        raise ValueError('base_url must be a non-empty URL without whitespace')
    url = urlsplit(value)
    port = url.port
    path = url.path.rstrip('/')
    if (url.scheme not in ('http', 'https') or not url.hostname or port == 0
            or url.netloc.endswith(':') or url.username is not None or url.password is not None
            or url.query or url.fragment or '?' in value or '#' in value
            or (path and not path.endswith('/v1'))):
        raise ValueError('base_url must be an HTTP(S) origin or URL ending in /v1 without credentials, query, or fragment')
    host = f'[{url.hostname}]' if ':' in url.hostname else url.hostname
    netloc = f'{host}:{port}' if port is not None else host
    return f'{url.scheme}://{netloc}{path or "/v1"}'


def _post_chat(endpoint: Endpoint, payload: dict, on_usage=None) -> tuple[str, str | None]:
    url = f'{normalize_base_url(endpoint.base_url)}/chat/completions'
    request = Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
        headers={'Content-Type': 'application/json', 'Authorization': 'Bearer local'},
        method='POST',
    )
    try:
        with urlopen(request, timeout=endpoint.timeout) as response:
            raw = response.read()
    except HTTPError as error:
        try:
            body = error.read(1000).decode('utf-8', errors='replace').strip()
        except OSError:
            body = ''
        finally:
            error.close()
        raise LLMError(f'HTTP {error.code} from {url}: {body or error.reason}') from error
    except (URLError, HTTPException, OSError) as error:
        detail = error.reason if isinstance(error, URLError) else error
        raise LLMError(f'Request to {url} failed: {detail}') from error

    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError) as error:
        raise LLMError(f'Malformed JSON response from {url}: {error}') from error
    if not isinstance(data, dict):
        raise LLMError(f'Expected JSON object response from {url}, got {type(data).__name__}')
    usage = data.get('usage')
    if on_usage is not None and isinstance(usage, dict):
        on_usage(usage)

    choices = data.get('choices')
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise LLMError(f'Missing choices in response from {url}')

    choice = choices[0]
    finish_reason = choice.get('finish_reason')
    message = choice.get('message')
    if not isinstance(message, dict):
        raise LLMError(f'Missing message in response from {url}')
    content = message.get('content')
    if content is None or (isinstance(content, str) and not content.strip()):
        raise LLMError(f'Empty model content (finish_reason={finish_reason!r})')
    if not isinstance(content, str):
        raise LLMError(f'Expected string message content, got {type(content).__name__}')
    return content, finish_reason


def chat_json(endpoint: Endpoint, messages: list[dict], schema_name: str,
              schema: dict, *, temperature: float = 0.0, on_usage=None) -> dict:
    payload = {
        'model': endpoint.model,
        'messages': messages,
        'max_tokens': endpoint.max_tokens,
        'temperature': temperature,
        'stream': False,
        'response_format': {
            'type': 'json_schema',
            'json_schema': {'name': schema_name, 'strict': True, 'schema': schema},
        },
    }
    content, finish_reason = _post_chat(endpoint, payload, on_usage=on_usage)
    try:
        parsed = json.loads(content)
    except ValueError as error:
        snippet = content.strip()[:200]
        raise LLMError(f'Malformed JSON in model content (finish_reason={finish_reason!r}): {error}: {snippet}') from error
    if not isinstance(parsed, dict):
        raise LLMError(f'Expected JSON object in model content, got {type(parsed).__name__}')
    return parsed


def chat_text(endpoint: Endpoint, messages: list[dict], *, temperature: float = 0.2,
              max_tokens: int | None = None, on_usage=None) -> str:
    payload = {
        'model': endpoint.model,
        'messages': messages,
        'max_tokens': endpoint.max_tokens if max_tokens is None else max_tokens,
        'temperature': temperature,
        'stream': False,
    }
    content, _ = _post_chat(endpoint, payload, on_usage=on_usage)
    return content.strip()
