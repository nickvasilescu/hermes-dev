"""Gateway side of the cloud PTY. Only the supplied workspace executes commands."""

import base64
import json
import re
import secrets
import shlex
from dataclasses import asdict, dataclass
from importlib.resources import files


_IDLE_SECONDS = 900

# Runs on the VM. Only open carries the worker source; every later request is a
# small one-shot socket client. -IS keeps checkout files off the Python path.
_CLIENT = '''
import base64, hashlib, json, os, socket, stat, subprocess, sys, tempfile

request = json.loads(base64.b64decode(sys.stdin.buffer.readline()))
if os.getcwd() != request.pop('cwd'):
    sys.exit(1)
key = hashlib.sha256(os.getcwdb() + b'/' + request.pop('terminal_id').encode()).hexdigest()
directory = os.path.join(tempfile.gettempdir(), 'hpty-' + key)
if request['action'] == 'terminal_open':
    allowed = ('HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_CTYPE', 'LC_ALL', 'TMPDIR')
    proc = subprocess.Popen(
        [sys.executable, '-IS', '-c', sys.stdin.buffer.read().decode(), directory,
         str(request['rows']), str(request['cols']), sys.argv[1]],
        start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, env={k: os.environ[k] for k in allowed if k in os.environ})
    reply = proc.stdout.readline()
else:
    try:
        fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
        os.fchdir(fd)
        os.close(fd)
        owner = os.stat('.')
        if owner.st_uid != os.geteuid() or stat.S_IMODE(owner.st_mode) != 0o700:
            sys.exit(1)
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(4)
            client.connect('pty')
            client.sendall(json.dumps(request).encode())
            client.shutdown(socket.SHUT_WR)
            reply = client.makefile('rb').read(262144)
    except (FileNotFoundError, ConnectionRefusedError):
        reply = b'{"status":"expired"}'
sys.stdout.buffer.write(reply)
'''


@dataclass(frozen=True)
class _Request:
    action: str
    cwd: str
    terminal_id: str
    rows: int | None = None
    cols: int | None = None
    cursor: int = 0
    text: str = ""


def _dimension(value: int | None) -> int | None:
    if value is not None and (type(value) is not int or not 2 <= value <= 1000):
        raise ValueError("Invalid terminal size")
    return value


def _request(action: str, params: dict, target: dict) -> _Request:
    cwd = target.get("cwd")
    if not (isinstance(cwd, str) and cwd.startswith("/") and cwd.isprintable()
            and len(cwd) <= 4096 and all(part not in ("", ".", "..") for part in cwd.split("/")[1:])):
        raise ValueError("Invalid workspace directory")
    if action not in ("terminal_open", "terminal_io", "terminal_close"):
        raise ValueError("Invalid terminal operation")
    opening = action == "terminal_open"
    handle = secrets.token_hex(16) if opening else params.get("terminal_id")
    if not isinstance(handle, str) or not re.fullmatch("[0-9a-f]{32}", handle):
        raise ValueError("Invalid terminal id")
    rows = _dimension(params.get("rows"))
    cols = _dimension(params.get("cols"))
    if opening:
        return _Request(action, cwd, handle, rows or 24, cols or 80)
    cursor = params.get("cursor") if action == "terminal_io" else 0
    if type(cursor) is not int or not 0 <= cursor < 2**53:
        raise ValueError("Invalid terminal cursor")
    text = params.get("text", "") if action == "terminal_io" else ""
    if not isinstance(text, str) or len(text) > 8192 or len(text.encode()) > 8192:
        raise ValueError("Invalid terminal input")
    return _Request(action, cwd, handle, rows, cols, cursor, text)


def _command(request: _Request) -> str:
    payload = base64.b64encode(json.dumps(asdict(request)).encode()).decode("ascii")
    source = ""
    if request.action == "terminal_open":
        source = files(__package__).joinpath("pty_worker.py").read_text(encoding="utf-8-sig")
    return f"python3 -IS -c {shlex.quote(_CLIENT)} {_IDLE_SECONDS} <<'PTY_DATA'\n{payload}\n{source}\nPTY_DATA"


def _valid_page(reply: dict, cursor: int) -> bool:
    return (reply.keys() <= {"text", "cursor", "exit_code"}
            and isinstance(reply.get("text"), str) and len(reply["text"]) <= 16384
            and type(reply.get("cursor")) is int and cursor <= reply["cursor"] < 2**53
            and type(reply.get("exit_code", 0)) is int)


def terminal(env, action: str, params: dict, target: dict) -> dict:
    """Submit exactly once: transport failure doesn't mean input wasn't delivered."""
    if getattr(env, "is_local", False) or getattr(env, "uses_host_filesystem", False):
        raise ValueError("A cloud workspace is required")
    request = _request(action, params, target)
    command = _command(request)
    try:
        result = env.execute(command, cwd=request.cwd, timeout=10)
        if result["returncode"] != 0 or len(result["output"]) > 262144:
            raise ValueError
        reply = json.loads(result["output"])
    except Exception:  # health: allow BLE001 -- provider exceptions can contain credentials or input
        reply = None
    if isinstance(reply, dict):
        if reply == {"status": "expired"}:
            raise ValueError("Terminal not found or expired")
        if reply == {"status": "invalid_cursor"}:
            raise ValueError("Invalid terminal cursor")
        if action == "terminal_io" and request.text and reply == {"status": "busy"}:
            # The worker refused the entire chunk before queuing bytes or resizing.
            return reply
        if action == "terminal_open" and reply == {"status": "opened"}:
            return {"terminal_id": request.terminal_id, "cursor": 0}
        if action == "terminal_close" and reply == {"status": "closed"}:
            return reply
        if action == "terminal_io" and _valid_page(reply, request.cursor):
            return reply
    raise ValueError("Remote terminal result unknown; request was not retried")
