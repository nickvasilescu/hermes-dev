"""Single-turn SDK worker. No Hermes credentials, shell or project code in its process."""

import json
import os
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path
from queue import Empty, Queue

from agent.memory_provider import spawn_context_thread
from agent.pi.mode import pi_home, sdk_path
from hermes_cli._startup_fast import project_root_str
from hermes_platform.resolver import locate_command


class PiError(ValueError):
    """A safe diagnostic for the user, never raw provider stderr."""


def _read(stdout, frames):
    try:
        for line in stdout:
            frames.put(line)
    finally:
        frames.put(None)


def _send(stdin, packet):
    stdin.write(json.dumps(packet).encode() + b"\n")
    stdin.flush()


def _receive(frames, interrupted):
    deadline = time.monotonic() + 180
    while not interrupted():
        try:
            line = frames.get(timeout=0.2)
        except Empty:
            if time.monotonic() >= deadline:
                raise PiError("Pi timed out waiting for the model.") from None
            continue
        if line is None:
            raise PiError("Pi stopped before completing the request. Check Node and the Pi installation.")
        packet = json.loads(line)
        if not isinstance(packet, dict):
            raise PiError("Invalid Pi response.")
        return packet
    return {"type": "interrupted"}


@contextmanager
def worker():
    # Never use the project cwd for SDK configuration or inherit NODE_OPTIONS,
    # provider keys, MCP credentials or another profile's Pi home.
    sdk = sdk_path()
    runner = Path(project_root_str()) / "hermes_cli/assets/pi-runner.mjs"
    env = {k: os.environ[k] for k in ("HOME", "USERPROFILE", "SystemRoot", "TMPDIR", "LANG") if k in os.environ}
    env["PI_CODING_AGENT_DIR"] = str(pi_home())
    with subprocess.Popen(
        [*locate_command("node").command, str(runner), str(sdk)], cwd=sdk.parent,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env,
    ) as process:
        frames = Queue()
        reader = spawn_context_thread(_read, name="pi-reader", args=(process.stdout, frames))
        reader.start()
        try:
            yield process.stdin, frames
        finally:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)
            reader.join(timeout=2)


def drive(request, handle, interrupted):
    """Keep tool execution on the owning turn thread (profile and approval contexts)."""
    with worker() as (stdin, frames):
        _send(stdin, request)
        while True:
            event = _receive(frames, interrupted)
            kind = event.get("type")
            if kind == "done":
                return
            if kind == "error":
                if event.get("code") == "model":
                    raise PiError("Pi does not support this Codex model. Select another model.")
                raise PiError("Pi could not start. Check the Pi SDK and its OpenAI Codex sign-in.")
            reply = handle(event)
            if kind == "interrupted":
                return
            if kind == "tool":
                _send(stdin, {"result": reply})
