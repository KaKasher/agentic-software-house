from dataclasses import dataclass
from http.client import HTTPException
import json
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from .runtime import opener_for_url


class LLMError(Exception):
    pass


class LLMHTTPError(LLMError):
    def __init__(self, status_code: int, message: str):
        self.status_code = status_code
        super().__init__(message)


@dataclass(frozen=True)
class Endpoint:
    base_url: str
    model: str
    context_window: int = 32768
    max_tokens: int = 8192
    timeout: float | None = None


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


def _post_chat_raw(endpoint: Endpoint, payload: dict, on_usage=None,
                   measurement: dict | None = None) -> tuple[dict, str | None, dict | None]:
    url = f'{normalize_base_url(endpoint.base_url)}/chat/completions'
    request = Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
        headers={'Content-Type': 'application/json', 'Authorization': 'Bearer local'},
        method='POST',
    )
    opener = opener_for_url(url)
    open_fn = opener.open if opener is not None else urlopen
    started = time.monotonic()
    if measurement is not None:
        measurement['started_at'] = time.time()
    try:
        with (open_fn(request, timeout=endpoint.timeout) if endpoint.timeout is not None else open_fn(request)) as response:
            raw = response.read()
            if measurement is not None:
                measurement['http_status'] = response.status
    except HTTPError as error:
        if measurement is not None:
            measurement['http_status'] = error.code
        try:
            body = error.read(1000).decode('utf-8', errors='replace').strip()
        except OSError:
            body = ''
        finally:
            error.close()
        raise LLMHTTPError(error.code, f'HTTP {error.code} from {url}: {body or error.reason}') from error
    except (URLError, HTTPException, OSError) as error:
        detail = error.reason if isinstance(error, URLError) else error
        raise LLMError(f'Request to {url} failed: {detail}') from error
    finally:
        if measurement is not None:
            measurement['duration_ms'] = (time.monotonic() - started) * 1000

    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError) as error:
        raise LLMError(f'Malformed JSON response from {url}: {error}') from error
    if not isinstance(data, dict):
        raise LLMError(f'Expected JSON object response from {url}, got {type(data).__name__}')
    raw_usage = data.get('usage')
    usage = raw_usage if isinstance(raw_usage, dict) else None
    if measurement is not None:
        for key in ('usage', 'timings'):
            if isinstance(data.get(key), dict):
                measurement[key] = data[key]
    if on_usage is not None and usage is not None:
        on_usage(usage)

    choices = data.get('choices')
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise LLMError(f'Missing choices in response from {url}')
    choice = choices[0]
    message = choice.get('message')
    if not isinstance(message, dict):
        raise LLMError(f'Missing message in response from {url}')
    return message, choice.get('finish_reason'), usage


def _traced_post(endpoint, payload, on_usage, requests):
    measurement = None
    if requests is not None:
        measurement = {}
        requests.append(measurement)
    return _post_chat_raw(endpoint, payload, on_usage, measurement)


def _extract_reasoning(message: dict) -> str | None:
    for key in ('reasoning_content', 'reasoning'):
        value = message.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return None


def _emit_trace(on_trace, **fields) -> None:
    if on_trace is not None:
        on_trace({k: v for k, v in fields.items() if v is not None})


def _require_content(message: dict, finish_reason: str | None) -> str:
    content = message.get('content')
    if content is None or (isinstance(content, str) and not content.strip()):
        raise LLMError(f'Empty model content (finish_reason={finish_reason!r})')
    if not isinstance(content, str):
        raise LLMError(f'Expected string message content, got {type(content).__name__}')
    return content


def _parse_json_object(content: str, finish_reason: str | None) -> dict:
    try:
        parsed = json.loads(content)
    except ValueError as error:
        snippet = content.strip()[:200]
        raise LLMError(f'Malformed JSON in model content (finish_reason={finish_reason!r}): {error}: {snippet}') from error
    if not isinstance(parsed, dict):
        raise LLMError(f'Expected JSON object in model content, got {type(parsed).__name__}')
    return parsed


def _extract_json_object(content: str, finish_reason: str | None) -> dict:
    text = content.strip()
    try:
        return _parse_json_object(text, finish_reason)
    except LLMError as first_error:
        decoder = json.JSONDecoder()
        for index, ch in enumerate(text):
            if ch != '{':
                continue
            try:
                obj, _ = decoder.raw_decode(text, index)
            except ValueError:
                continue
            if isinstance(obj, dict):
                return obj
        raise first_error


def chat_json(endpoint: Endpoint, messages: list[dict], schema_name: str,
              schema: dict, *, temperature: float = 0.0, on_usage=None,
              on_trace=None) -> dict:
    base = {
        'model': endpoint.model,
        'messages': messages,
        'max_tokens': endpoint.max_tokens,
        'temperature': temperature,
        'stream': False,
    }
    payload = {
        **base,
        'response_format': {
            'type': 'json_schema',
            'json_schema': {'name': schema_name, 'strict': True, 'schema': schema},
        },
    }
    requests = [] if on_trace is not None else None
    meta = {'model': endpoint.model, 'schema': schema_name, 'messages': messages,
            'context_window': endpoint.context_window, 'requests': requests}
    message = finish_reason = usage = content = None
    fallback = None
    try:
        try:
            message, finish_reason, usage = _traced_post(endpoint, payload, on_usage, requests)
            content = _require_content(message, finish_reason)
            parsed = _parse_json_object(content, finish_reason)
        except LLMError as error:
            if message is not None or not (isinstance(error, LLMHTTPError) and error.status_code == 400):
                raise
            # Some llama.cpp chat templates (e.g. Nanbeige) reject json_schema grammars with HTTP 400;
            # fall back to forced single-tool calling with the same JSON schema.
            fallback = 'tool_call'
            tool_payload = {
                **base,
                'tools': [{'type': 'function', 'function': {
                    'name': schema_name,
                    'description': f'Return structured {schema_name} JSON.',
                    'parameters': schema,
                }}],
                'tool_choice': {'type': 'function', 'function': {'name': schema_name}},
            }
            message, finish_reason, usage = _traced_post(endpoint, tool_payload, on_usage, requests)
            tool_calls = message.get('tool_calls')
            raw_args = None
            if isinstance(tool_calls, list) and tool_calls and isinstance(tool_calls[0], dict):
                args = (tool_calls[0].get('function') or {}).get('arguments')
                if isinstance(args, str) and args.strip():
                    raw_args = args
            if raw_args is not None:
                content = raw_args
                parsed = _parse_json_object(content, finish_reason)
            else:
                fallback_content = message.get('content')
                if isinstance(fallback_content, str) and fallback_content.strip():
                    content = fallback_content
                    parsed = _extract_json_object(content, finish_reason)
                else:
                    raise LLMError(f'Expected tool call for {schema_name} (finish_reason={finish_reason!r})') from error
    except LLMError as error:
        _emit_trace(
            on_trace, **meta, fallback=fallback,
            reasoning=_extract_reasoning(message) if message is not None else None,
            content=content if isinstance(content, str) else None,
            finish_reason=finish_reason, usage=usage, error=str(error),
        )
        raise
    _emit_trace(
        on_trace, **meta, fallback=fallback,
        reasoning=_extract_reasoning(message), content=content, parsed=parsed,
        finish_reason=finish_reason, usage=usage,
    )
    return parsed


def chat_text(endpoint: Endpoint, messages: list[dict], *, temperature: float = 0.2,
              max_tokens: int | None = None, on_usage=None, on_trace=None) -> str:
    payload = {
        'model': endpoint.model,
        'messages': messages,
        'max_tokens': endpoint.max_tokens if max_tokens is None else max_tokens,
        'temperature': temperature,
        'stream': False,
    }
    requests = [] if on_trace is not None else None
    meta = {'model': endpoint.model, 'messages': messages,
            'context_window': endpoint.context_window, 'requests': requests}
    message = finish_reason = usage = content = None
    try:
        message, finish_reason, usage = _traced_post(endpoint, payload, on_usage, requests)
        content = _require_content(message, finish_reason).strip()
    except LLMError as error:
        _emit_trace(
            on_trace, **meta,
            reasoning=_extract_reasoning(message) if message is not None else None,
            content=content, finish_reason=finish_reason, usage=usage, error=str(error),
        )
        raise
    _emit_trace(
        on_trace, **meta, reasoning=_extract_reasoning(message),
        content=content, finish_reason=finish_reason, usage=usage,
    )
    return content
