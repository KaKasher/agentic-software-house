import argparse
from contextlib import ExitStack
from pathlib import Path

from ..cli_common import install_sigterm_handler
from ..memory import DEFAULT_MEMORY_PATH
from ..roster import DEFAULT_ROSTER
from .server import DEFAULT_PROJECTS_DIR, DEFAULT_RUNS_DIR, DEFAULT_STATIC_DIR, create_server


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Duck Software House Studio web server.')
    parser.add_argument('--host', default='127.0.0.1', help='Bind host (default: 127.0.0.1)')
    parser.add_argument('--port', type=int, default=8765, help='Bind port (default: 8765)')
    parser.add_argument('--runs', type=Path, default=DEFAULT_RUNS_DIR, help='Runs directory (default: runs)')
    parser.add_argument('--roster', type=Path, default=DEFAULT_ROSTER, help='Roster JSON file (default: config/agents.json)')
    parser.add_argument('--memory', type=Path, default=DEFAULT_MEMORY_PATH, help='Default memory journal path')
    parser.add_argument('--projects', type=Path, default=DEFAULT_PROJECTS_DIR, help='Projects briefs directory')
    parser.add_argument('--static', type=Path, default=DEFAULT_STATIC_DIR, help='Static web bundle directory')
    args = parser.parse_args(argv)

    server = create_server(
        host=args.host,
        port=args.port,
        runs_dir=args.runs,
        roster_path=args.roster,
        memory_path=args.memory,
        projects_dir=args.projects,
        static_dir=args.static,
    )
    actual_host, actual_port = server.server_address[:2]
    print(f'Duck Studio server listening on http://{actual_host}:{actual_port}', flush=True)
    if not Path(args.static).is_dir():
        print(f'Note: static bundle not found at {args.static}. Run `npm run build --prefix web` or use Vite dev server.', flush=True)
    with ExitStack() as stack:
        install_sigterm_handler(stack)
        try:
            server.serve_forever(poll_interval=0.2)
        except (KeyboardInterrupt, SystemExit):
            pass
        finally:
            server.manager.stop_active()
            server.shutdown()
            server.server_close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
