"""One fresh provider command per RPC, with a real PTY in a disposable VM stand-in."""

import os
import stat
import subprocess
from importlib import import_module

import pytest

from gateway.workspace.terminal import terminal
from terminal_backends.environment import BaseEnvironment
from tests.waiting import kill_if_alive, pid_gone, wait_until


class VM(BaseEnvironment):
    def __init__(self, home):
        self.root = home / "repo's $(touch injected)"
        self.root.mkdir()
        self.tmp = home / "private tmp"
        self.tmp.mkdir()
        super().__init__(cwd=str(home), timeout=10, persist_env=False)
        self.target = {"cwd": str(self.root), "token": "control-secret"}
        self.environ = {
            "HOME": str(home), "PATH": os.environ["PATH"], "TMPDIR": str(self.tmp),
            "LANG": "C.UTF-8", "PROVIDER_TOKEN": "provider-secret",
        }
        self.opened = set()
        self.executions = 0

    def execute(self, command, cwd="", **kwargs):
        self.executions += 1
        assert "control-secret" not in command
        assert cwd == self.target["cwd"]
        return super().execute(command, cwd=cwd, **kwargs)

    def get_temp_dir(self):
        return str(self.tmp)

    def _run_bash(self, cmd_string, **kwargs):
        # Retain BaseEnvironment's quoting, marker parsing and timeouts; only
        # replace the channel that runs the wrapped script in a fresh session.
        return subprocess.Popen(["bash", "-c", cmd_string], cwd=self.cwd, env=self.environ,
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, start_new_session=True)

    def cleanup(self):
        """The fixture owns all resources."""

    def call(self, action, **params):
        result = terminal(self, action, params, self.target)
        if action == "terminal_open":
            self.opened.add(result["terminal_id"])
        if action == "terminal_close":
            self.opened.remove(params["terminal_id"])
        return result

    def send_until(self, handle, text, marker, **resize):
        output = ""

        def poll():
            nonlocal output, text
            result = self.call("terminal_io", **handle, text=text, **resize)
            text = ""
            resize.clear()
            handle["cursor"] = result["cursor"]
            output += result["text"]
            return marker in output

        wait_until(poll, what=marker)
        return output


@pytest.fixture
def vm(tmp_path):
    sandbox = VM(tmp_path.resolve())
    yield sandbox
    for terminal_id in sandbox.opened.copy():
        sandbox.call("terminal_close", terminal_id=terminal_id)
    assert not list(sandbox.tmp.iterdir())


@pytest.mark.platforms("posix")
def test_shell_is_a_persistent_remote_pty_and_close_reaps_it(vm):
    handle = vm.call("terminal_open", cols=93, rows=31)
    assert handle["cursor"] == 0
    initial = vm.send_until(handle, 'echo $$ > shell.pid; tty; pwd; value=ok; stty size\r', "31 93")
    assert "/dev/" in initial and str(vm.root) in initial
    assert vm.cwd == str(vm.root.parent)
    assert not (vm.root.parent / "injected").exists()
    pid = int((vm.root / "shell.pid").read_text())
    assert not pid_gone(pid)
    cursor = handle["cursor"]
    output = vm.send_until(handle, 'echo "result:$value"; stty size\r', "47 117", cols=117, rows=47)
    assert "result:ok" in output and "31 93" not in output
    assert handle["cursor"] > cursor
    assert vm.call("terminal_close", terminal_id=handle["terminal_id"]) == {"status": "closed"}
    wait_until(lambda: pid_gone(pid), what="remote shell exit")


@pytest.mark.platforms("posix")
def test_exit_follows_last_page_and_cursor_replays_only_output(vm):
    handle = vm.call("terminal_open", cols=80, rows=24)
    result = vm.call("terminal_io", **handle, text=(
        'echo "auth:${PROVIDER_TOKEN:-unset}"; '
        'python3 -IS -c \'print("界" * 35000)\'; exit 17\r'
    ))
    pages = []

    def read_page():
        nonlocal result
        pages.append(result["text"])
        if "exit_code" in result:
            return True
        handle["cursor"] = result["cursor"]
        result = vm.call("terminal_io", **handle)

    wait_until(read_page, what="terminal exit")
    assert result["exit_code"] == 17
    assert max(map(len, pages)) <= 16384
    output = "".join(pages)
    assert "auth:unset" in output and "provider-secret" not in output
    assert "界" * 35000 in output
    assert vm.call("terminal_io", **handle) == result
    assert vm.call("terminal_io", terminal_id=handle["terminal_id"], cursor=result["cursor"]) == {
        "text": "", "cursor": result["cursor"], "exit_code": 17,
    }


@pytest.mark.platforms("posix")
def test_private_handle_is_bound_to_checkout_and_invalid_after_close(vm):
    handle = vm.call("terminal_open")
    directory, = vm.tmp.iterdir()
    assert stat.S_IMODE(directory.stat().st_mode) == 0o700
    other = vm.root.parent / "other"
    other.mkdir()
    vm.target["cwd"] = str(other)
    try:
        with pytest.raises(ValueError, match="expired"):
            vm.call("terminal_io", **handle, text="touch crossed\r")
    finally:
        vm.target["cwd"] = str(vm.root)
    with pytest.raises(ValueError, match="cursor"):
        vm.call("terminal_io", terminal_id=handle["terminal_id"], cursor=10**9, text="touch crossed\r")
    vm.send_until(handle, 'echo "ok:$((3+5))"\r', "ok:8")
    assert not (vm.root / "crossed").exists()
    vm.call("terminal_close", **handle)
    with pytest.raises(ValueError, match="expired"):
        vm.call("terminal_io", **handle)


def test_only_explicit_queue_refusal_is_retryable(vm, monkeypatch):
    def busy(command, **kwargs):
        return {"returncode": 0, "output": '{"status":"busy"}'}

    monkeypatch.setattr(vm, "execute", busy)
    handle = {"terminal_id": "a" * 32, "cursor": 0}
    assert vm.call("terminal_io", **handle, text="x" * 8192) == {"status": "busy"}
    with pytest.raises(ValueError, match="not retried"):
        vm.call("terminal_close", **handle)


def test_rejects_bad_input_before_dispatch(vm):
    vm.target["cwd"] = "/checkout"
    handle = {"terminal_id": "a" * 32, "cursor": 0}
    for bad in ({"cols": False}, {"cols": 65536}, {"rows": 0}, {"rows": "24"},
                {"cursor": -1}, {"cursor": 2**53}, {"cursor": True}, {"text": 0},
                {"text": "界" * 3000}, {"terminal_id": "../other"}):
        with pytest.raises(ValueError):
            vm.call("terminal_io", **(handle | bad))
    for action in ("terminal_io", "terminal_close", "unknown"):
        with pytest.raises(ValueError):
            vm.call(action)
    for cwd in (".", "", "/check/../other", "/check\nother", None):
        vm.target["cwd"] = cwd
        with pytest.raises(ValueError):
            vm.call("terminal_io", **handle)
    vm.target["cwd"] = "/checkout"
    vm.is_local = True
    with pytest.raises(ValueError):
        vm.call("terminal_open")
    assert vm.executions == 0


@pytest.mark.platforms("posix")
def test_uncertain_delivery_is_not_replayed_or_returned_as_output(vm, monkeypatch):
    handle = vm.call("terminal_open")
    execute = vm.execute

    def lose_reply(command, **kwargs):
        execute(command, **kwargs)
        raise TimeoutError("provider-secret")

    def corrupt_reply(command, **kwargs):
        execute(command, **kwargs)
        return {"returncode": 0, "output": '{"text":"provider-secret","cursor":-1,"auth":"control-secret"}'}

    for failure in (lose_reply, corrupt_reply):
        before = vm.executions
        with monkeypatch.context() as patch:
            patch.setattr(vm, "execute", failure)
            with pytest.raises(ValueError, match="not retried") as exc:
                vm.call("terminal_io", **handle, text="echo received >> receipt\r")
        assert "secret" not in str(exc.value)
        assert vm.executions == before + 1
    vm.send_until(handle, 'echo "done:$((1+2))"\r', "done:3")
    assert (vm.root / "receipt").read_text().splitlines() == ["received", "received"]


@pytest.mark.platforms("posix")
def test_idle_expiry_removes_endpoint_and_stops_foreground_job(vm, monkeypatch):
    monkeypatch.setattr(import_module("gateway.workspace.terminal"), "_IDLE_SECONDS", 2)
    handle = vm.call("terminal_open")
    vm.send_until(handle, (
        'echo $$ $PPID > pids; python3 -IS -c \'import os, signal; '
        'signal.signal(signal.SIGHUP, signal.SIG_IGN); '
        'print(os.getpid(), file=open("job.pid", "w")); print("ready:", 5+6); signal.pause()\'\r'
    ), "ready: 11")
    job = int((vm.root / "job.pid").read_text())
    pids = [int(p) for p in (vm.root / "pids").read_text().split()]
    try:
        wait_until(lambda: not list(vm.tmp.iterdir()), what="idle terminal cleanup")
        vm.opened.remove(handle["terminal_id"])
        wait_until(lambda: all(pid_gone(pid) for pid in [*pids, job]), what="terminal processes exit")
        with pytest.raises(ValueError, match="expired"):
            vm.call("terminal_io", **handle)
    finally:
        kill_if_alive(job)


@pytest.mark.platforms("posix")
def test_lost_client_does_not_destroy_shell_or_its_bounded_scrollback(vm):
    handle = vm.call("terminal_open")
    vm.send_until(handle, 'python3 -IS -c \'print("x" * 300000)\'; echo "end:$((6+7))"\r', "end:13")
    # A provider cancellation can close the short-lived client mid-frame.
    directory, = vm.tmp.iterdir()
    subprocess.run(["python3", "-IS", "-c",
                    "import socket; s = socket.socket(socket.AF_UNIX); s.connect('pty'); s.sendall(b'{')"],
                   cwd=directory, env=vm.environ, timeout=5, check=True)
    old = vm.call("terminal_io", terminal_id=handle["terminal_id"], cursor=0)
    assert "truncated" in old["text"] and old["cursor"] > len(old["text"])
    assert len(old["text"]) <= 16384
    output = vm.send_until(handle, 'echo "next:$((7+8))"\r', "next:15")
    assert "truncated" not in output
