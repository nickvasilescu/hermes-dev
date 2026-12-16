"""Remote workspace contract against a disposable checkout and an offline SSH origin."""

import json
import os
import subprocess
import sys

import pytest


pytestmark = pytest.mark.platforms("posix")
BRANCH = "hermes/6eca0b64d0f1311d"
REPO = "example/project"
ORIGIN = f"git@github.com:{REPO}.git"
URL = f"https://github.com/{REPO}/pull/17"


class Sandbox:
    def __init__(self, home):
        self.root = home / "checkout with spaces"
        self.root.mkdir()
        self.cwd = "/session/elsewhere"
        self.target = dict(backend="fixture", repository=REPO, base="main", branch=BRANCH, cwd=str(self.root))
        self.environ = {
            "HOME": str(home), "PATH": os.environ["PATH"], "TMPDIR": str(home),
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_ALLOW_PROTOCOL": "file:ssh",
            "GIT_AUTHOR_NAME": "Agent", "GIT_AUTHOR_EMAIL": "agent@example.test",
            "GIT_COMMITTER_NAME": "Agent", "GIT_COMMITTER_EMAIL": "agent@example.test",
            "GIT_SSH_VARIANT": "ssh", "GIT_SSH_COMMAND": '"$HOME/ssh"',
        }

    def git(self, *args, bare=False):
        cwd = self.root.parent / "remote.git" if bare else self.root
        return subprocess.check_output(["git", *args], cwd=cwd, env=self.environ, timeout=20, text=True).strip()

    def remote_objects(self):
        return self.git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)", bare=True)

    def execute(self, command, *, cwd, timeout, **kwargs):
        assert cwd == str(self.root)
        result = subprocess.run(["bash", "-c", command], cwd=cwd, env=self.environ,
                                timeout=timeout, check=False, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        return {"returncode": result.returncode, "output": result.stdout}

    def call(self, action, **params):
        from gateway.workspace.checkout import operate

        return operate(self, action, params, self.target)


@pytest.fixture
def vm(tmp_path):
    sandbox = Sandbox(tmp_path.resolve())
    ssh = tmp_path / "ssh"
    ssh.write_text('''#!/bin/sh
if [ "$1" = "-o" ] && [ "$2" = "SendEnv=GIT_PROTOCOL" ]; then shift 2; fi
case "$*" in
  "git@github.com git-upload-pack 'example/project.git'") exec git-upload-pack "$HOME/remote.git" ;;
  "git@github.com git-receive-pack 'example/project.git'") exec git-receive-pack "$HOME/remote.git" ;;
  *) exit 1 ;;
esac
''')
    ssh.chmod(0o700)
    sandbox.git("init", "-b", "main", "--bare", str(tmp_path / "remote.git"))
    sandbox.git("init", "-b", "main")
    sandbox.git("remote", "add", "origin", ORIGIN)
    (sandbox.root / "README").write_text("before\n")
    (sandbox.root / ".gitignore").write_text("*.ignored\n")
    sandbox.git("add", ".")
    sandbox.git("commit", "-m", "base")
    sandbox.git("push", "-u", "origin", "main")
    sandbox.git("switch", "-c", BRANCH)
    return sandbox


def test_browse_uses_explicit_remote_root_and_never_follows_links(vm):
    directory = vm.root / "docs"
    directory.mkdir()
    name = "what's $(touch injected).md"
    (directory / name).write_text("hi!\n")
    (directory / "jump").symlink_to(vm.root.parent, target_is_directory=True)
    (directory / "alias").symlink_to(vm.root / "README")
    (directory / ".env.local").write_text("private")
    assert {row["name"] for row in vm.call("list", path="")["entries"]} == {"docs", "README", ".gitignore"}
    assert vm.call("list", path="docs")["entries"] == [dict(name=name, path=f"docs/{name}", directory=False)]
    assert vm.call("read", path=f"docs/{name}")["text"] == "hi!\n"
    assert not (vm.root / "injected").exists()
    for path in ("docs/jump/ssh", "docs/alias", "../ssh", "/etc/passwd", "docs/../README",
                 ".git/config", ".GIT/config", "docs/.env.local", "docs\\alias", "", "docs//alias"):
        with pytest.raises(ValueError):
            vm.call("read", path=path)
    with pytest.raises(ValueError):
        vm.call("list", path="docs/jump")
    assert vm.cwd == "/session/elsewhere"


def test_ship_refuses_an_incomplete_review_even_with_a_matching_revision(vm, gh):
    (vm.root / "big").write_text("x" * 500_000)
    before = vm.git("rev-parse", "HEAD")
    review = vm.call("review")
    assert review["truncated"]
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=review["revision"])
    assert vm.git("rev-parse", "HEAD") == before


def test_review_never_accepts_a_binary_placeholder_as_a_complete_diff(vm):
    asset = vm.root / "asset"
    asset.write_bytes(b"binary\0payload")
    with pytest.raises(ValueError):
        vm.call("review")
    asset.write_text("visible text\n")
    (vm.root / ".gitattributes").write_text("asset -diff\n")
    assert "+visible text" in vm.call("review")["text"]


def test_review_binds_history_and_full_working_tree_without_touching_index(vm):
    (vm.root / "added").write_text("committed\n")
    vm.git("add", "added")
    vm.git("commit", "-m", "already committed")
    (vm.root / "README").write_text("staged\n")
    vm.git("add", "README")
    (vm.root / "README").write_text("actual\n")
    (vm.root / "untracked").write_text("new\n")
    (vm.root / "ignored.ignored").write_text("private\n")
    before = vm.git("status", "--porcelain")
    result = vm.call("review")
    assert {k: result[k] for k in ("repository", "branch", "base", "truncated")} == dict(
        repository=REPO, branch=BRANCH, base="main", truncated=False)
    assert all(part in result["text"] for part in ("-before", "+actual", "+committed", "+++ b/untracked", "+new"))
    assert "private" not in result["text"] and "staged" not in result["text"]
    assert vm.git("status", "--porcelain") == before
    assert vm.call("review") == result
    vm.git("commit", "--allow-empty", "-m", "new parent, identical final tree")
    assert vm.call("review")["revision"] != result["revision"]
    (vm.root / "big").write_text("x" * 500_000)
    large = vm.call("review")
    assert large["truncated"] and len(large["text"]) < 500_000
    assert vm.call("read", path="big")["truncated"]
    (vm.root / "big").write_text("x" * 500_000 + "!")
    assert vm.call("review")["revision"] != large["revision"]


def test_review_rejects_sensitive_paths_and_symlinks(vm):
    for item in (".env", ".npmrc", "id_rsa", "secret.pem", "odd\nheader"):
        path = vm.root / item
        path.write_text("internal-only")
        with pytest.raises(ValueError, match="^(?!.*internal-only)"):
            vm.call("review")
        path.unlink()
    (vm.root / "link").symlink_to(vm.root.parent / "ssh")
    with pytest.raises(ValueError):
        vm.call("review")


@pytest.fixture
def gh(vm, monkeypatch):
    """Only executable on the host test PATH; the guest uses its own PATH."""
    home = vm.root.parent
    binary = home / "gh"
    binary.write_text(f"#!{sys.executable}\n" + '''
import json
import sys
from pathlib import Path

home = Path(__file__).parent
args = sys.argv[1:]
if args[0] == "api":
    assert args[1:] == ["repos/example/project/branches/main/protection"]
    print((home / "protection").read_text())
    sys.exit(0)
with (home / "commands").open("a") as log:
    print(json.dumps(args), file=log)
assert args[0] == "pr"
for flag, value in (("--repo", "example/project"), ("--base", "main"), ("--head", "hermes/6eca0b64d0f1311d")):
    assert args[args.index(flag) + 1] == value
if args[1] == "create":
    (home / "created").touch()
    print("https://github.com/unverified/other/pull/1")
elif args[1] == "list":
    if not (home / "created").exists():
        print("[]")
    else:
        obj = home / "remote.git" / "refs/heads/hermes/6eca0b64d0f1311d"
        data = (home / "response").read_text().replace("$OID", obj.read_text().strip() if obj.exists() else "missing")
        print(data)
else:
    sys.exit(1)
''')
    binary.chmod(0o700)
    monkeypatch.setenv("PATH", str(home))
    (home / "protection").write_text(json.dumps({
        "enforce_admins": {"enabled": True}, "allow_deletions": {"enabled": False},
        "allow_force_pushes": {"enabled": False},
    }))
    fake = dict(url=URL, state="OPEN", mergedAt=None, headRefName=BRANCH, headRefOid="$OID",
                headRepositoryOwner={"login": "example"}, headRepository={"name": "project", "nameWithOwner": REPO},
                isCrossRepository=False, baseRefName="main")
    (home / "response").write_text(json.dumps([fake]))
    return fake


@pytest.mark.parametrize("field", ["allow_deletions", "allow_force_pushes", "enforce_admins", "missing"])
def test_ship_requires_server_protection_before_committing_or_publishing(vm, gh, field):
    # An up-to-date base ref does not participate in Git's atomic push transaction.
    policy = vm.root.parent / "protection"
    proof = json.loads(policy.read_text())
    if field == "missing":
        policy.unlink()
    else:
        proof[field]["enabled"] = field != "enforce_admins"
        policy.write_text(json.dumps(proof))
    before = vm.git("rev-parse", "HEAD")
    (vm.root / "README").write_text("reviewed\n")
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=vm.call("review")["revision"])
    assert vm.git("rev-parse", "HEAD") == before
    assert not vm.git("branch", "--list", BRANCH, bare=True)
    assert not (vm.root.parent / "commands").exists()


def test_ship_rechecks_the_base_after_receive_before_opening_a_pr(vm, gh):
    (vm.root / "README").write_text("reviewed\n")
    hook = vm.root.parent / "remote.git/hooks/post-receive"
    hook.write_text("#!/bin/sh\ngit update-ref -d refs/heads/main\n")
    hook.chmod(0o700)
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=vm.call("review")["revision"])
    assert not (vm.root.parent / "commands").exists()


def test_ship_confirms_full_snapshot_pushes_to_only_session_branch_and_reuses_verified_pr(vm, gh):
    main = vm.git("rev-parse", "main", bare=True)
    (vm.root / "README").write_text("after\n")
    (vm.root / "new").write_text("new\n")
    (vm.root / "private.ignored").write_text("ignored")
    title = "fix: user's $(touch injected) --repo other/other"
    revision = vm.call("review")["revision"]
    result = vm.call("ship", title=title, revision=revision)
    pushed = vm.git("rev-parse", BRANCH, bare=True)
    assert result == dict(url=URL, branch=BRANCH, revision=pushed)
    assert pushed == vm.git("rev-parse", "HEAD") and main == vm.git("rev-parse", "main", bare=True)
    assert vm.git("show", BRANCH + ":new", bare=True) == "new"
    assert vm.git("show", BRANCH + ":README", bare=True) == "after"
    assert "private.ignored" not in vm.git("ls-tree", "--name-only", BRANCH, bare=True)
    assert not vm.git("status", "--porcelain") and not (vm.root / "injected").exists()
    assert vm.git("log", "-1", "--format=%s") == title
    assert vm.call("ship", title=title, revision=vm.call("review")["revision"]) == result
    commands = [json.loads(row) for row in (vm.root.parent / "commands").read_text().splitlines()]
    assert [row[1] for row in commands] == ["list", "create", "list", "list"]
    assert commands[1][commands[1].index("--title") + 1] == title


def test_ship_rejects_stale_review_wrong_identity_and_flag_injection_before_commit(vm, gh):
    before = vm.git("rev-parse", "HEAD")
    path = vm.root / "new"
    path.write_text("review me")
    revision = vm.call("review")["revision"]
    path.write_text("not reviewed")
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=revision)
    path.write_text("review me")
    for title in ("", "--base=other", "multi\nline", "x" * 1024):
        with pytest.raises(ValueError):
            vm.call("ship", title=title, revision=revision)
    vm.git("switch", "main")
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=revision)
    vm.git("switch", BRANCH)
    vm.git("remote", "set-url", "--push", "origin", "https://private@github.com/example/project.git")
    with pytest.raises(ValueError, match="^(?!.*private)"):
        vm.call("ship", title="Ship", revision=revision)
    assert before == vm.git("rev-parse", "HEAD")
    assert not vm.git("branch", "--list", BRANCH, bare=True)
    assert not (vm.root.parent / "commands").exists()


def _merged(vm, gh):
    (vm.root / "new").write_text("new")
    vm.git("add", "new")
    vm.git("commit", "-m", "agent commit")
    vm.git("push", "origin", BRANCH)
    head = vm.git("rev-parse", "HEAD")
    gh.update(state="MERGED", mergedAt="2026-11-01T00:00:00Z", headRefOid=head)
    (vm.root.parent / "response").write_text(json.dumps([gh]))
    (vm.root.parent / "created").touch()
    return head


def test_recovery_requires_clean_session_and_persisted_matching_remote_copy(vm, gh):
    head = _merged(vm, gh)
    proof = dict(revision=head, branch=BRANCH, url=URL)
    assert vm.call("recoverable") == proof
    (vm.root / "dirty").write_text("not checked in")
    vm.git("config", "status.showUntrackedFiles", "no")
    with pytest.raises(ValueError):
        vm.call("recoverable")
    (vm.root / "dirty").unlink()
    vm.git("update-index", "--assume-unchanged", "README")
    (vm.root / "README").write_text("hidden change")
    with pytest.raises(ValueError):
        vm.call("recoverable")
    vm.git("update-index", "--no-assume-unchanged", "README")
    vm.git("restore", "README")
    vm.git("update-ref", "refs/pull/17/head", vm.git("rev-parse", "main"), bare=True)
    with pytest.raises(ValueError):
        vm.call("recoverable")
    vm.git("update-ref", "-d", "refs/pull/17/head", bare=True)
    vm.git("update-ref", "refs/heads/" + BRANCH, vm.git("rev-parse", "main"), bare=True)
    with pytest.raises(ValueError):
        vm.call("recoverable")
    vm.git("update-ref", "-d", "refs/heads/" + BRANCH, bare=True)
    with pytest.raises(ValueError):
        vm.call("recoverable")
    # GitHub can delete the branch on merge and retain the PR's exact head ref.
    vm.git("update-ref", "refs/pull/17/head", head, bare=True)
    assert vm.call("recoverable") == proof
    vm.git("switch", "--detach")
    with pytest.raises(ValueError):
        vm.call("recoverable")


def test_recovery_rejects_unverified_or_ambiguous_merged_pr(vm, gh):
    _merged(vm, gh)
    for fields in (dict(state="OPEN"), dict(mergedAt=None), dict(headRefOid="f" * 40),
                   dict(headRefName="other"), dict(baseRefName="release"), dict(isCrossRepository=True),
                   dict(headRepositoryOwner={"login": "other"}), dict(url=URL + "?credential=private"),
                   dict(url="https://example.org/example/project/pull/123")):
        (vm.root.parent / "response").write_text(json.dumps([{**gh, **fields}]))
        with pytest.raises(ValueError, match="^(?!.*private)"):
            vm.call("recoverable")
    for rows in ([], [gh, gh]):
        (vm.root.parent / "response").write_text(json.dumps(rows))
        with pytest.raises(ValueError):
            vm.call("recoverable")
    assert all('"merged"' in row for row in (vm.root.parent / "commands").read_text().splitlines())


def test_non_fast_forward_and_unverifiable_push_never_create_pr(vm, gh):
    # A different writer owns the remote tip. The checkout must never rewind it.
    parent = vm.git("rev-parse", "HEAD")
    remote = vm.git("commit-tree", "HEAD^{tree}", "-p", parent, "-m", "other writer")
    vm.git("push", "origin", remote + ":refs/heads/" + BRANCH)
    (vm.root / "new").write_text("our change")
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=vm.call("review")["revision"])
    assert vm.git("rev-parse", BRANCH, bare=True) == remote
    assert not (vm.root.parent / "commands").exists()
    vm.git("update-ref", "-d", "refs/heads/" + BRANCH, bare=True)
    # The receive succeeds, but the remote discards the ref immediately.
    hook = vm.root.parent / "remote.git/hooks/post-receive"
    hook.write_text(f"#!/bin/sh\ngit update-ref -d refs/heads/{BRANCH}\n")
    hook.chmod(0o700)
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=vm.call("review")["revision"])
    assert not vm.git("branch", "--list", BRANCH, bare=True)
    assert not (vm.root.parent / "commands").exists()


def test_no_credential_values_or_backend_diagnostics_returned(vm, monkeypatch, gh):
    token = "ghp_" + "a" * 36
    (vm.root / "README").write_text("Authorization: Bearer " + token)
    assert token not in vm.call("read", path="README")["text"]
    assert token not in vm.call("review")["text"]
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=vm.call("review")["revision"])
    (vm.root / "README").write_text("a normal change")
    with pytest.raises(ValueError):
        vm.call("ship", title=token, revision=vm.call("review")["revision"])
    assert vm.git("rev-parse", "HEAD") == vm.git("rev-parse", "main")

    def backend_failure(*args, **kwargs):
        raise RuntimeError("private: " + token)

    monkeypatch.setattr(vm, "execute", backend_failure)
    with pytest.raises(ValueError) as failure:
        vm.call("review")
    assert token not in str(failure.value) and "private" not in str(failure.value)


def test_review_does_not_keep_untracked_objects(vm):
    (vm.root / "untracked").write_text("not staged")
    before = vm.git("count-objects", "-v")
    vm.call("review")
    assert vm.git("count-objects", "-v") == before


def test_review_rejects_credentials_committed_then_removed(vm):
    (vm.root / ".env").write_text("internal-only")
    vm.git("add", ".env")
    vm.git("commit", "-m", "accidental secret")
    vm.git("rm", ".env")
    vm.git("commit", "-m", "delete secret")
    with pytest.raises(ValueError):
        vm.call("review")


@pytest.mark.parametrize("hidden", ["credential", "binary", "non-utf8", "message", "oversized"])
def test_ship_refuses_unsafe_history_behind_a_clean_diff(vm, gh, hidden):
    refs = vm.git("show-ref", bare=True)
    before = vm.remote_objects()
    credential = "Authorization: Bearer " + "x" * 36
    readme = vm.root / "README"
    readme.write_bytes({
        "credential": credential.encode(), "binary": b"a\0b", "non-utf8": b"\xff",
        "message": b"draft", "oversized": b"a" * 500_000 + credential.encode(),
    }[hidden])
    body = credential if hidden == "message" else "initial changes"
    vm.git("commit", "-am", "Draft", "-m", body)
    readme.write_text("safe final version\n")
    vm.git("commit", "-am", "Finish")
    head = vm.git("rev-parse", "HEAD")
    review = vm.call("review")
    assert "+safe final version" in review["text"] and not review["truncated"]
    assert credential not in json.dumps(review)
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=review["revision"])
    assert vm.git("show-ref", bare=True) == refs
    assert vm.remote_objects() == before
    assert vm.git("rev-parse", "HEAD") == head
    assert not (vm.root.parent / "commands").exists()


@pytest.mark.parametrize("removed", ["rewound", "deleted"])
def test_ship_never_republishes_history_removed_from_the_remote_base(vm, gh, removed):
    original = vm.git("rev-parse", "main")
    readme = vm.root / "README"
    readme.write_text("Authorization: Bearer " + "x" * 36)
    vm.git("commit", "-am", "Draft")
    credential = vm.git("rev-parse", "HEAD:README")
    readme.write_text("before\n")
    vm.git("commit", "-am", "Remove credential")
    vm.git("push", "origin", "HEAD:main")
    readme.write_text("safe final version\n")
    vm.git("commit", "-am", "Finish")

    # An administrator scrubs the upstream history without updating this checkout.
    if removed == "rewound":
        vm.git("update-ref", "refs/heads/main", original, bare=True)
    else:
        vm.git("update-ref", "-d", "refs/heads/main", bare=True)
    vm.git("prune", "--expire=now", bare=True)
    refs = vm.git("for-each-ref", bare=True)
    before = vm.remote_objects()
    assert credential not in before and vm.git("rev-parse", "origin/main^:README") == credential
    review = vm.call("review")
    assert "+safe final version" in review["text"] and not review["truncated"]
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=review["revision"])
    assert vm.git("for-each-ref", bare=True) == refs
    assert vm.remote_objects() == before
    assert not (vm.root.parent / "commands").exists()


@pytest.mark.parametrize("race", ["tracking", "remote"])
def test_ship_checks_the_reviewed_base_through_push_negotiation(vm, gh, race):
    (vm.root / "README").write_text("reviewed\n")
    vm.git("commit", "-am", "Finish")
    revision = vm.call("review")["revision"]
    before = vm.remote_objects()
    # Move the tracking ref during the remote probe, or delete the server's
    # base after the last probe but before receive-pack advertises its refs.
    (vm.root.parent / "race").write_text('''set -e
case "$RACE:$*" in
  tracking:*git-upload-pack*) git update-ref refs/remotes/origin/main HEAD ;;
  remote:*git-receive-pack*) git --git-dir="$HOME/remote.git" update-ref -d refs/heads/main ;;
esac
exec "$HOME/ssh" "$@"
''')
    vm.environ.update(GIT_SSH_COMMAND='sh "$HOME/race"', RACE=race)
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=revision)
    if race == "tracking":
        assert vm.git("rev-parse", "origin/main") == vm.git("rev-parse", "HEAD")
    else:
        assert not vm.git("branch", "--list", "main", bare=True)
    assert not vm.git("branch", "--list", BRANCH, bare=True)
    assert vm.remote_objects() == before
    assert not (vm.root.parent / "commands").exists()


def test_ship_preserves_safe_intermediate_commits(vm, gh):
    # The upstream tree is not newly published history.
    (vm.root / "asset").write_bytes(b"upstream\0binary")
    vm.git("add", "asset")
    vm.git("commit", "-m", "Upstream asset")
    vm.git("push", "origin", "HEAD:main")
    readme = vm.root / "README"
    readme.write_text("draft\n")
    vm.git("commit", "-am", "Draft")
    readme.write_text("final\n")
    vm.git("commit", "-am", "Finish")
    head = vm.git("rev-parse", "HEAD")
    revision = vm.call("review")["revision"]
    # An ordinary upstream advance needn't invalidate a review. The new tip
    # exists only on the server when Ship starts.
    base = vm.git("rev-parse", "origin/main")
    tip = vm.git("commit-tree", "main^{tree}", "-p", base, "-m", "Upstream", bare=True)
    vm.git("update-ref", "refs/heads/main", tip, base, bare=True)
    assert vm.git("rev-parse", "origin/main") == base
    result = vm.call("ship", title="Ship", revision=revision)
    assert vm.git("rev-parse", "main", bare=True) == tip
    assert result["revision"] == head == vm.git("rev-parse", BRANCH, bare=True)
    assert vm.git("show", BRANCH + "^:README", bare=True) == "draft"


def test_confirmation_and_cleanup_recheck_after_remote_round_trip(vm, gh, monkeypatch):
    path = vm.root / "new"
    path.write_text("reviewed")
    review = vm.call("review")
    execute = vm.execute

    def change_after_response(*args, **kwargs):
        reply = execute(*args, **kwargs)
        path.write_text("a later edit")
        return reply

    monkeypatch.setattr(vm, "execute", change_after_response)
    with pytest.raises(ValueError):
        vm.call("ship", title="Ship", revision=review["revision"])
    assert vm.git("rev-parse", "HEAD") == vm.git("rev-parse", "main")
    assert not (vm.root / ".git/index.lock").exists()
    _merged(vm, gh)
    with pytest.raises(ValueError):
        vm.call("recoverable")


def test_disallows_host_execution_and_malformed_or_oversized_guest_replies(vm, monkeypatch):
    vm.uses_host_filesystem = True
    with pytest.raises(ValueError):
        vm.call("read", path="README")
    vm.uses_host_filesystem = False
    for action, payload in (("list", {"entries": [{"name": "child", "path": "../child", "directory": False}]}),
                            ("review", {"text": "", "revision": "not-a-hash"}),
                            ("read", {"text": "a" * 1_100_000})):
        reply = {"returncode": 0, "output": json.dumps(dict(payload, truncated=False))}
        monkeypatch.setattr(vm, "execute", lambda *args, result=reply, **kwargs: result)
        with pytest.raises(ValueError):
            vm.call(action, path="")
