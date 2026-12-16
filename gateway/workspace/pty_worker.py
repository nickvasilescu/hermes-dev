"""Standalone POSIX VM program, transmitted as source; never run on the gateway."""

import codecs
import errno
import json
import os
import select
import signal
import socket
import struct
import sys
import time
from contextlib import suppress

if os.name == "posix":
    import fcntl
    import termios


class Shell:
    def __init__(self, rows, cols):
        self.rows, self.cols = rows, cols
        self.history = ""
        self.cursor = 0
        self.exit_code = None
        self.pending = bytearray()
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.pid, self.fd = os.forkpty()
        if self.pid == 0:
            try:
                self.resize(0)
                os.environ.update(TERM="xterm-256color", COLORTERM="truecolor", HISTFILE=os.devnull)
                os.execlp("bash", "bash", "--noprofile", "--norc", "-i")
            finally:
                os._exit(127)
        os.set_blocking(self.fd, False)

    def resize(self, fd):
        size = struct.pack("HHHH", self.rows, self.cols, 0, 0)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, size)

    def poll(self):
        if self.exit_code is None:
            pid, status = os.waitpid(self.pid, os.WNOHANG)
            if pid:
                self.exit_code = os.waitstatus_to_exitcode(status)

    def read(self, fd):
        try:
            data = os.read(fd, 65536)
        except BlockingIOError:
            return
        except OSError as exc:
            if exc.errno != errno.EIO:  # Linux PTY EOF; BSD returns b''.
                raise
            data = b""
        if not data:
            os.close(fd)
            self.fd = None
            self.pending.clear()
        chunk = self.decoder.decode(data, final=not data)
        self.history = (self.history + chunk)[-262144:]
        self.cursor += len(chunk)

    def io(self, request):
        if request["cursor"] > self.cursor:
            return {"status": "invalid_cursor"}
        data = request["text"].encode()
        if len(self.pending) + len(data) > 65536:
            return {"status": "busy"}
        if self.fd is not None and (request["rows"] or request["cols"]):
            self.rows = request["rows"] or self.rows
            self.cols = request["cols"] or self.cols
            self.resize(self.fd)
        if self.fd is not None:
            self.pending.extend(data)
        start = self.cursor - len(self.history)
        offset = max(0, request["cursor"] - start)
        notice = "\r\n[terminal output truncated]\r\n" if request["cursor"] < start else ""
        text = self.history[offset:offset + 16384 - len(notice)]
        result = {"text": notice + text, "cursor": start + offset + len(text)}
        # PTY bytes can still be queued after waitpid reports shell exit.
        if self.fd is None and self.exit_code is not None and result["cursor"] == self.cursor:
            result["exit_code"] = self.exit_code
        return result

    def close(self):
        if self.fd is not None:
            # Job control puts a running command in its own process group. A
            # hangup alone does not stop a foreground job ignoring SIGHUP.
            with suppress(OSError):
                foreground = os.tcgetpgrp(self.fd)
                if foreground > 1 and foreground != self.pid:
                    os.killpg(foreground, signal.SIGKILL)  # windows-footgun: ok — POSIX guest job control
            os.close(self.fd)
        if self.exit_code is None:
            with suppress(ProcessLookupError):
                os.kill(self.pid, signal.SIGKILL)  # windows-footgun: ok — POSIX guest shell
            os.waitpid(self.pid, 0)


def serve(listener, shell, idle_seconds):
    deadline = time.monotonic() + idle_seconds
    while time.monotonic() < deadline:
        shell.poll()
        readers = [listener] if shell.fd is None else [listener, shell.fd]
        readable, writable, _ = select.select(readers, [shell.fd] if shell.pending else [], [], 1)
        if shell.fd in readable:
            shell.read(shell.fd)
        if writable and shell.fd is not None:
            with suppress(BlockingIOError):
                del shell.pending[:os.write(shell.fd, shell.pending)]
        if listener in readable:
            client, _ = listener.accept()
            client.settimeout(2)
            try:
                with client.makefile("rb") as stream:
                    request = json.loads(stream.read(65536))
            except (ConnectionError, TimeoutError, ValueError):
                client.close()
                continue
            if request["action"] == "terminal_close":
                return client
            # A vanished reader must never tear down the PTY or reapply input.
            response = shell.io(request)
            with client, suppress(ConnectionError, TimeoutError):
                client.sendall(json.dumps(response).encode())
            deadline = time.monotonic() + idle_seconds
    return None


def main(directory, rows, cols, idle_seconds):
    os.mkdir(directory, 0o700)
    try:
        shell = Shell(rows, cols)
        try:
            # A relative socket fits even under long provider temp paths. The
            # shell inherited the checkout as cwd before we changed directory.
            os.chdir(directory)
            with socket.socket(socket.AF_UNIX) as listener:
                listener.bind("pty")
                listener.listen(8)
                print(json.dumps({"status": "opened"}), flush=True)
                sys.stdout.close()
                closing = serve(listener, shell, idle_seconds)
        finally:
            shell.close()
    finally:
        with suppress(FileNotFoundError):
            os.unlink(os.path.join(directory, "pty"))
        os.rmdir(directory)
    if closing:
        with closing:
            closing.sendall(b'{"status":"closed"}')


if __name__ == "__main__":
    main(sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]))
