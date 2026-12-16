"""Standalone POSIX guest program. Only wire limits and name policy are shared with the host."""

import codecs
import hashlib
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from typing import NamedTuple


MAX_BYTES = 128 * 1024
MAX_ENTRIES = 500
_PRIVATE = {
    ".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".netrc", "_netrc", ".npmrc",
    ".pypirc", ".git-credentials", ".gitconfig", "credentials", "credentials.json", "secrets.json",
    "id_dsa", "id_rsa", "id_ed25519", "id_ecdsa", "auth.json", ".envrc", ".pgpass", ".my.cnf",
    ".secrets", ".secret", ".vault", ".bash_history", ".zsh_history", ".gitcookies", "hosts.yml",
}


def allowed_name(name):
    lower = name.casefold()
    return (name not in ("", ".", "..") and name.isprintable() and "/" not in name and "\\" not in name
            and lower not in _PRIVATE and lower != ".env" and not lower.startswith(".env.")
            and not lower.endswith((".pem", ".key", ".p12", ".pfx", ".env", ".jks")))


def _listing(fd, path):
    entries = []
    budget = MAX_BYTES
    truncated = False
    with os.scandir(fd) as stream:
        for item in stream:
            if not allowed_name(item.name):
                continue
            directory = item.is_dir(follow_symlinks=False)
            if not directory and not item.is_file(follow_symlinks=False):
                continue
            child = os.path.join(path, item.name)
            budget -= len(json.dumps(child)) + len(json.dumps(item.name))
            if len(entries) >= MAX_ENTRIES or budget < 0:
                truncated = True
                break
            entries.append(dict(name=item.name, path=child, directory=directory))
    entries.sort(key=lambda row: (not row["directory"], row["name"].casefold()))
    return dict(entries=entries, truncated=truncated)


def _text(data):
    if b"\0" in data:
        raise ValueError
    truncated = len(data) > MAX_BYTES
    text = codecs.getincrementaldecoder("utf-8")().decode(data[:MAX_BYTES], final=not truncated)
    return dict(text=text, truncated=truncated)


def _browse(action, path):
    parts = [] if not path and action == "list" else path.split("/")
    if not all(map(allowed_name, parts)):
        raise ValueError
    # Pin each directory by fd. A concurrent rename must not turn a checked
    # ancestor into an unchecked symlink between validation and open().
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(".", flags | os.O_DIRECTORY)
    try:
        for part in parts if action == "list" else parts[:-1]:
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        if action == "list":
            return _listing(fd, path)
        file_fd = os.open(parts[-1], flags, dir_fd=fd)
        with os.fdopen(file_fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError
            return _text(stream.read(MAX_BYTES + 1))
    finally:
        os.close(fd)


class _Index(NamedTuple):
    path: str
    objects: str = ""


def _git(*args, index=None, preview=False, stdin=subprocess.DEVNULL):
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"}
    for name in ("GIT_DIR", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY"):
        env.pop(name, None)
    if index:
        env["GIT_INDEX_FILE"] = index.path
        if index.objects:
            env["GIT_OBJECT_DIRECTORY"] = index.objects
            env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = os.path.abspath(".git/objects")
    command = ["git", "--no-pager", "--no-replace-objects", "--git-dir=.git", "--work-tree=.",
               "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", *args]
    # Keep even a pathological diff out of the sandbox's response buffer. Only
    # previews can be truncated; partial evidence must never authorize a push.
    limit = MAX_BYTES if preview else 8 * 1024 * 1024
    with subprocess.Popen(command, env=env, stdin=stdin, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        assert proc.stdout is not None
        data = proc.stdout.read(limit + 1)
        if len(data) > limit:
            proc.kill()
            if not preview:
                raise ValueError
        elif proc.wait(timeout=60):
            raise ValueError
    return data


def _oid(*args, index=None):
    value = _git(*args, index=index).decode("ascii").rstrip("\n")
    if not re.fullmatch("[0-9a-f]{40}", value):
        raise ValueError
    return value


def _check_index():
    # status deliberately hides skip-worktree/assume-unchanged entries. A
    # hidden edit is neither safe to omit from Ship nor safe to discard.
    if any(not entry.startswith(b"H ") for entry in _git("ls-files", "-v", "-z").split(b"\0") if entry):
        raise ValueError
    pending = ("index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge")
    if any(os.path.lexists(os.path.join(".git", name)) for name in pending):
        raise ValueError


def _identity(request):
    if not os.path.isdir(".git") or os.path.islink(".git") or os.path.islink(".git/index"):
        raise ValueError
    _check_index()
    branch = "refs/heads/" + request["branch"]
    if _git("symbolic-ref", "HEAD") != (branch + "\n").encode():
        raise ValueError
    allowed = {(prefix + request["repository"] + suffix + "\n").encode().lower()
               for prefix in ("https://github.com/", "git@github.com:", "ssh://git@github.com/")
               for suffix in ("", ".git")}
    # Check both configured and effective URLs: insteadOf, pushInsteadOf and
    # additional pushurls can otherwise send the confirmed tree elsewhere.
    for url in (_git("config", "--get-all", "remote.origin.url"),
                _git("remote", "get-url", "--all", "origin"),
                _git("remote", "get-url", "--push", "--all", "origin")):
        if url.lower() not in allowed:
            raise ValueError
    return _oid("rev-parse", "--verify", "HEAD^{commit}")


def _check_paths(base, head, fork, tree, index):
    # A credential file added and removed on the branch vanishes from the
    # net diff, but its blob would still be included in a push.
    history = _git("log", "--format=", "--name-only", "-z", "--no-renames", "--root", "-m", base + ".." + head, "--")
    names = {name.decode() for name in history.split(b"\0") if name}
    for name in names:
        if not all(map(allowed_name, name.split("/"))):
            raise ValueError
    raw = _git("diff", "--raw", "-z", "--no-renames", "--ignore-submodules=none", fork, tree, "--", index=index)
    fields = raw.rstrip(b"\0").split(b"\0") if raw else []
    for header, name in zip(fields[::2], fields[1::2], strict=True):
        modes = header[1:].split()[:2]
        if not set(modes) <= {b"000000", b"100644", b"100755"}:
            raise ValueError
        if not all(map(allowed_name, name.decode().split("/"))):
            raise ValueError
    return names


def _history(base, head, names):
    # Inspect raw objects, not rendered patches: merges, empty commits and
    # attributes must not hide a message or an intermediate version of a file.
    objects = _git("rev-list", "--objects", "--no-object-names", base + ".." + head, "--")
    with tempfile.TemporaryFile(dir=".git") as ids:
        ids.write(objects)
        ids.seek(0)
        batch = io.BytesIO(_git("cat-file", "--batch", stdin=ids))
    evidence = list(names)
    remaining = MAX_BYTES - sum(len(name.encode()) for name in names)
    for expected in objects.splitlines():
        oid, kind, size = batch.readline().split()
        data = batch.read(int(size))
        if oid != expected or batch.read(1) != b"\n":
            raise ValueError
        if kind == b"tree":  # Binary directory records; the paths were checked separately.
            continue
        remaining -= len(data)
        if kind not in (b"commit", b"blob") or remaining < 0 or b"\0" in data:
            raise ValueError
        evidence.append(data.decode())
    return evidence


def _tracking_base(request):
    return _oid("show-ref", "--verify", "--hash", "refs/remotes/origin/" + request["base"])


def _verify(request):
    # No fetch, staging, or diff: a worker can resume with edits in this checkout.
    _oid("merge-base", "--all", _identity(request), _tracking_base(request))
    return dict(verified=True)


def _snapshot(request, base, head, index):
    fork = _oid("merge-base", "--all", base, head)
    shutil.copyfile(".git/index", index.path)
    staged = _oid("write-tree", index=index)
    _git("add", "-A", "--", ".", index=index)
    tree = _oid("write-tree", index=index)
    names = _check_paths(base, head, fork, tree, index)
    history = _history(base, head, names) if request.get("audit") else []
    state = [request["repository"], request["base"], request["branch"], base, fork, head, staged, tree]
    revision = hashlib.sha256(json.dumps(state).encode()).hexdigest()
    return fork, tree, revision, history


def _review(request):
    head = _identity(request)
    with tempfile.TemporaryDirectory(dir=".git") as temp:
        # Keep unstaged data out of the checkout's permanent object store.
        index = _Index(os.path.join(temp, "index"), os.path.abspath(os.path.join(temp, "objects")))
        os.mkdir(index.objects)
        fork, tree, revision, history = _snapshot(request, _tracking_base(request), head, index)
        # A binary placeholder is not a review. Force the bytes through our bounded UTF-8/NUL check.
        data = _git("diff", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
                    "--src-prefix=a/", "--dst-prefix=b/", fork, tree, "--", index=index, preview=True)
    return dict(_text(data), revision=revision, history=history, base_commit=fork)


def _confirmed_commit(request, base):
    head = _identity(request)
    # Take Git's normal index lock *before* observing the staged state. The
    # proposed tree is immutable; don't run git add again after confirmation.
    lock = ".git/index.lock"
    with open(lock, "xb"):
        pass
    try:
        fork, tree, revision, _ = _snapshot(request, base, head, _Index(lock))
        if (revision != request["revision"] or _tracking_base(request) != base
                or tree == _oid("rev-parse", fork + "^{tree}")):
            raise ValueError
        if tree != _oid("rev-parse", head + "^{tree}"):
            commit = _oid("commit-tree", tree, "-p", head, "-m", request["title"])
            _git("update-ref", "refs/heads/" + request["branch"], commit, head)
            head = commit
        os.replace(lock, ".git/index")
    except BaseException:
        os.unlink(lock)
        raise
    return head


def _remote_refs(*refs):
    rows = _git("ls-remote", "--refs", "origin", *refs).decode().splitlines()
    if not rows:
        raise ValueError
    tips = {}
    for row in rows:
        oid, name = row.split("\t")
        if name not in refs or name in tips or not re.fullmatch("[0-9a-f]{40}", oid):
            raise ValueError
        tips[name] = oid
    return tips


def _verify_remote(head, *refs):
    # A merged branch can be deleted while the PR ref remains. At least one
    # copy must survive, and every advertised copy must agree.
    if set(_remote_refs(*refs).values()) != {head}:
        raise ValueError


def _publication_base(ref, base):
    # The audit excluded everything reachable from this exact reviewed OID.
    # That remains safe after a fast-forward, but not a rewind or rewrite.
    tip = _remote_refs(ref)[ref]
    if tip != base:
        # Fetch only the advertised tip, without advancing any tracking refs.
        _git("fetch", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules",
             "--no-prune", "--no-auto-maintenance", "--refmap=", "origin", tip)
        _git("merge-base", "--is-ancestor", base, tip)
    return tip


def _clean_head(request):
    head = _identity(request)
    if _git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"):
        raise ValueError
    return head


def _ship(request):
    _identity(request)
    base = _tracking_base(request)
    base_ref = "refs/heads/" + request["base"]
    tip = _publication_base(base_ref, base)
    head = _confirmed_commit(request, base)
    if _clean_head(request) != head or _tracking_base(request) != base:
        raise ValueError
    ref = "refs/heads/" + request["branch"]
    # The lease checks only receive-pack's advertisement. Server protection
    # (verified on the host) must prevent deletion and rewinds during receive.
    # ^{object} prevents a hex-named local branch from matching a source.
    _git("-c", "remote.origin.mirror=false", "push", "--atomic", "--no-follow-tags", "--no-recurse-submodules",
         "--force-with-lease=" + base_ref + ":" + tip, "origin",
         tip + "^{object}:" + base_ref, head + "^{object}:" + ref)
    _verify_remote(head, ref)
    _publication_base(base_ref, tip)
    return dict(revision=head)


def _recoverable(request):
    # Query GitHub on the host between the two observations. On return check
    # both a live remote copy and the local state, never a cached tracking ref.
    if "pull" in request:
        if _identity(request) != request["revision"]:
            raise ValueError
        _verify_remote(request["revision"], "refs/heads/" + request["branch"],
                       "refs/pull/" + request["pull"] + "/head")
    return dict(revision=_clean_head(request))


def _run(request):
    if os.getcwd() != request["cwd"]:
        raise ValueError
    if request["action"] in ("list", "read"):
        return _browse(request["action"], request["path"])
    operations = {"verify": _verify, "review": _review, "ship": _ship, "recoverable": _recoverable}
    return operations[request["action"]](request)


if __name__ == "__main__":
    try:
        print(json.dumps(_run(json.loads(sys.argv[1])), separators=(",", ":")))
    except (OSError, ValueError):
        sys.exit(1)
