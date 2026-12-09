from http import HTTPStatus
import mimetypes
from pathlib import Path

from .fs import safe_subpath


def serve_static(handler, static_root: Path, assets_root: Path, req_path: str) -> None:
    rel = 'index.html' if req_path in ('', '/') else req_path.lstrip('/')
    target: Path | None = None
    try:
        cand = safe_subpath(static_root, rel)
        if cand.is_file():
            target = cand
    except ValueError:
        handler._send_error_json(HTTPStatus.FORBIDDEN, 'Forbidden')
        return

    if target is None and rel.startswith('assets/'):
        asset_rel = rel.removeprefix('assets/')
        if asset_rel.endswith('_voxels.json'):
            try:
                asset_cand = safe_subpath(assets_root, asset_rel)
                if asset_cand.is_file():
                    target = asset_cand
            except ValueError:
                handler._send_error_json(HTTPStatus.FORBIDDEN, 'Forbidden')
                return

    if target is None:
        if '.' not in Path(rel).name and (static_root / 'index.html').is_file():
            target = static_root / 'index.html'
        else:
            handler._send_error_json(HTTPStatus.NOT_FOUND, 'Not found')
            return

    try:
        data = target.read_bytes()
    except OSError as error:
        handler._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, str(error))
        return

    mime, _ = mimetypes.guess_type(target.name)
    if target.suffix == '.js':
        mime = 'application/javascript'
    elif target.suffix == '.css':
        mime = 'text/css'
    elif target.suffix == '.json':
        mime = 'application/json'
    content_type = mime or 'application/octet-stream'
    if content_type.startswith('text/') or content_type in ('application/javascript', 'application/json'):
        content_type = f'{content_type}; charset=utf-8'

    handler.send_response(HTTPStatus.OK)
    handler.send_header('Content-Type', content_type)
    handler.send_header('Content-Length', str(len(data)))
    handler.send_header('Cache-Control', 'no-cache')
    handler.end_headers()
    try:
        handler.wfile.write(data)
    except (BrokenPipeError, ConnectionResetError, OSError):
        return
