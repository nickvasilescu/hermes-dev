"""Desktop worktrees made over /api/git (remote gateways): `.worktreeinclude` files and the retain lock."""

import subprocess
from pathlib import Path

import pytest

from hermes_cli import web_git, worktree_ops


def _git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout


@pytest.fixture
def repo(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "home"))
    (tmp_path / "home").mkdir()
    root = tmp_path / "repo"
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    # A dir-only `node_modules/` ignore does not cover the symlinked copy: info/exclude must.
    (root / ".gitignore").write_text(".env\nnode_modules/\n.worktrees/\n")
    _git(root, "add", ".gitignore")
    _git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "root")
    (root / ".env").write_text("TOKEN=1\n")
    (root / "node_modules").mkdir()
    (root / ".worktreeinclude").write_text("# deps\n.env\nnode_modules\n../escape\n")
    return root


def _lock_reason(root, tree):
    return worktree_ops._worktree_lock_reason(str(root), str(tree), 5)


def test_retained_tree_gets_includes_and_a_lock_the_sweep_understands(repo, tmp_path):
    result = web_git.worktree_add(str(repo), {"name": "hermes-ab12", "branch": "hermes/ab12", "retain": True})
    tree = Path(result["path"])

    assert result["retained"] is True
    assert (tree / ".env").read_text() == "TOKEN=1\n"
    assert (tree / "node_modules").is_symlink()
    assert not (tree.parent / "escape").exists()
    assert _git(tree, "status", "--porcelain") == ""

    found, reason = _lock_reason(repo, tree)
    assert found and reason == f"hermes session=desktop db={tmp_path / 'home'}"
    # The sweep parses it as a session lock tied to that profile's store, not a foreign leftover.
    match = worktree_ops._HERMES_LOCK_RE.fullmatch(reason)
    assert match and match.group(2) == str(tmp_path / "home")


def test_unretained_tree_stays_unlocked(repo):
    result = web_git.worktree_add(str(repo), {"name": "plain", "branch": "hermes/plain"})

    assert result["retained"] is False
    assert _lock_reason(repo, result["path"]) == (True, None)


def test_remove_drops_only_the_desktop_lock(repo):
    ours = web_git.worktree_add(str(repo), {"name": "ours", "branch": "hermes/ours", "retain": True})
    web_git.worktree_remove(str(repo), ours["path"], False)
    assert not Path(ours["path"]).exists()

    cli = web_git.worktree_add(str(repo), {"name": "cli", "branch": "hermes/cli"})
    _git(repo, "worktree", "lock", "--reason", "hermes pid=1", cli["path"])
    with pytest.raises(RuntimeError):
        web_git.worktree_remove(str(repo), cli["path"], False)
    assert Path(cli["path"]).exists()
