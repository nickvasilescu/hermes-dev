"""The ship control's remote half (/api/git/ship/*): real repos against a bare origin; gh is faked
at its process boundary (``web_git._run``) since tests never reach GitHub."""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

import pytest

from hermes_cli import web_git, web_git_ship


def _git(cwd: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout


def _commit(cwd: Path, path: str, text: str, message: str) -> None:
    (cwd / path).write_text(text, encoding="utf-8")
    _git(cwd, "add", "-A")
    _git(cwd, "commit", "-qm", message)


def _clone(origin: Path, dest: Path) -> Path:
    _git(origin.parent, "clone", "-q", str(origin), str(dest))
    _git(dest, "config", "user.email", "t@example.com")
    _git(dest, "config", "user.name", "Test")
    return dest


@pytest.fixture
def origin(tmp_path) -> Path:
    seed = tmp_path / "seed"
    seed.mkdir()
    _git(seed, "init", "-q", "-b", "main")
    _git(seed, "config", "user.email", "t@example.com")
    _git(seed, "config", "user.name", "Test")
    _commit(seed, "readme.md", "hello\n", "root")
    bare = tmp_path / "origin.git"
    _git(tmp_path, "init", "-q", "--bare", "-b", "main", str(bare))
    _git(seed, "push", "-q", str(bare), "main")
    return bare


@pytest.fixture
def work(origin, tmp_path) -> Path:
    return _clone(origin, tmp_path / "work")


class FakeGh:
    """Stands in for the ``gh`` process; every other argv runs for real."""

    def __init__(self, real_run):
        self.calls: list[list[str]] = []
        self._replies: list[tuple[list[str], int, str, str]] = []
        self._real_run = real_run

    def on(self, *prefix: str, rc: int = 0, out: str = "", err: str = "") -> None:
        self._replies.append((list(prefix), rc, out, err))

    def __call__(self, argv, cwd, timeout, env):
        if argv[0] != "gh":
            return self._real_run(argv, cwd, timeout, env)
        args = list(argv[1:])
        self.calls.append(args)
        rc, out, err = next(((r, o, e) for p, r, o, e in self._replies if args[:len(p)] == p),
                            (1, "", "unexpected gh call"))
        return subprocess.CompletedProcess(argv, rc, out, err)

    def call(self, *prefix: str) -> list[str]:
        return next(c for c in self.calls if c[:len(prefix)] == list(prefix))


@pytest.fixture
def gh(monkeypatch):
    real_which = web_git.shutil.which
    monkeypatch.setattr(web_git.shutil, "which", lambda name, *a, **k: "/fake/gh" if name == "gh" else real_which(name, *a, **k))
    fake = FakeGh(web_git._run)
    monkeypatch.setattr(web_git, "_run", fake)
    return fake


@pytest.fixture
def no_gh(monkeypatch):
    real_which = web_git.shutil.which
    monkeypatch.setattr(web_git.shutil, "which", lambda name, *a, **k: None if name == "gh" else real_which(name, *a, **k))


# ── status ───────────────────────────────────────────────────────────────────


def test_status_is_none_off_repo(tmp_path):
    plain = tmp_path / "plain"
    plain.mkdir()
    assert web_git_ship.ship_status(str(plain)) is None
    assert web_git_ship.ship_status(str(tmp_path / "missing")) is None


def test_status_of_a_fresh_clone(work, no_gh):
    assert web_git_ship.ship_status(str(work)) == {
        "ghReady": False, "branch": "main", "defaultBranch": "main", "upstream": "origin/main",
        "hasOrigin": True, "ahead": 0, "behind": 0, "aheadOfDefault": 0, "behindBase": 0, "changed": 0,
        "pr": None,
    }


def test_status_counts_ahead_behind_against_upstream(work, origin, tmp_path, no_gh):
    other = _clone(origin, tmp_path / "other")
    _commit(other, "theirs.txt", "x\n", "theirs")
    _git(other, "push", "-q")
    _commit(work, "ours.txt", "y\n", "ours")
    _git(work, "fetch", "-q")
    (work / "readme.md").write_text("edited\n", encoding="utf-8")
    (work / "new.txt").write_text("new\n", encoding="utf-8")

    status = web_git_ship.ship_status(str(work))
    assert (status["ahead"], status["behind"], status["changed"]) == (1, 1, 2)
    # On the default branch itself there is nothing "ahead of default" to ship.
    assert status["aheadOfDefault"] == 0


def test_new_branch_carries_changes_and_counts_commits_ahead_of_default(work, no_gh):
    (work / "wip.txt").write_text("wip\n", encoding="utf-8")
    assert web_git_ship.ship_create_branch(str(work), "feat/ship") == {"branch": "feat/ship"}
    assert (work / "wip.txt").read_text(encoding="utf-8") == "wip\n"
    _git(work, "add", "-A")
    _git(work, "commit", "-qm", "wip")

    status = web_git_ship.ship_status(str(work))
    assert status["branch"] == "feat/ship"
    assert status["upstream"] is None
    assert (status["ahead"], status["behind"], status["aheadOfDefault"]) == (0, 0, 1)


def test_detached_head_has_no_branch(work, no_gh):
    _git(work, "checkout", "-q", "--detach")
    assert web_git_ship.ship_status(str(work))["branch"] is None


def test_status_without_origin_or_default(tmp_path, no_gh):
    repo = tmp_path / "solo"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "trunk")
    _git(repo, "config", "user.email", "t@example.com")
    _git(repo, "config", "user.name", "Test")
    _commit(repo, "a.txt", "a\n", "a")
    status = web_git_ship.ship_status(str(repo))
    assert (status["hasOrigin"], status["defaultBranch"], status["aheadOfDefault"]) == (False, None, 0)


def test_status_maps_the_current_branch_pr(work, gh):
    _git(work, "switch", "-qc", "feat/pr")
    gh.on("auth", "status")
    gh.on("pr", "view", out=json.dumps({
        "number": 12, "url": "https://github.com/o/r/pull/12", "title": "Ship it", "state": "OPEN",
        "isDraft": True, "baseRefName": "main", "headRefName": "feat/pr", "mergeable": "CONFLICTING",
        "reviewDecision": "CHANGES_REQUESTED", "additions": 3, "deletions": 1, "changedFiles": 2,
        "statusCheckRollup": [{"__typename": "CheckRun", "name": "ci", "status": "COMPLETED",
                               "conclusion": "SUCCESS", "detailsUrl": "https://ci/1"}],
    }))

    status = web_git_ship.ship_status(str(work))
    assert status["ghReady"] is True
    assert status["pr"] == {
        "number": 12, "url": "https://github.com/o/r/pull/12", "title": "Ship it", "state": "open",
        "draft": True, "baseBranch": "main", "headBranch": "feat/pr", "mergeable": "conflicting",
        "reviewDecision": "changes_requested", "additions": 3, "deletions": 1, "changedFiles": 2,
        "checks": {"state": "success", "passed": 1, "failed": 0, "pending": 0,
                   "items": [{"name": "ci", "state": "success", "url": "https://ci/1"}]},
        "autoMerge": False,
    }


def test_status_asks_for_no_pr_on_the_default_branch_or_without_one(work, gh):
    gh.on("auth", "status")
    assert web_git_ship.ship_status(str(work))["pr"] is None
    assert not any(c[:2] == ["pr", "view"] for c in gh.calls)

    _git(work, "switch", "-qc", "feat/none")
    gh.on("pr", "view", rc=1, err="no pull requests found")
    assert web_git_ship.ship_status(str(work))["pr"] is None


def _github_origin(work: Path, origin: Path) -> None:
    """origin reads as github.com/me/repo while git still talks to the local bare repo."""
    _git(work, "config", f"url.{origin}.insteadOf", "https://github.com/me/repo.git")
    _git(work, "remote", "set-url", "origin", "https://github.com/me/repo.git")


def _push_to_main(origin: Path, clone: Path, path: str) -> None:
    if not clone.exists():
        _clone(origin, clone)
    _git(clone, "pull", "-q")
    _commit(clone, path, f"{path}\n", f"add {path}")
    _git(clone, "push", "-q", "origin", "main")


def test_behind_base_counts_base_commits_the_branch_lacks(work, origin, tmp_path, no_gh):
    _git(work, "switch", "-qc", "feat/behind")
    _push_to_main(origin, tmp_path / "other", "theirs.txt")
    # No PR: nothing fetches on the status poll, so the last-known base counts.
    assert web_git_ship.ship_status(str(work))["behindBase"] == 0
    _git(work, "fetch", "-q")
    assert web_git_ship.ship_status(str(work))["behindBase"] == 1
    _git(work, "switch", "-q", "main")
    assert web_git_ship.ship_status(str(work))["behindBase"] == 0  # the base itself


def test_behind_base_of_a_pr_branch_fetches_its_base_at_most_every_few_minutes(work, origin, tmp_path, gh, monkeypatch):
    monkeypatch.setattr(web_git_ship, "_base_fetched_at", {})
    _git(work, "switch", "-qc", "feat/pr")
    gh.on("auth", "status")
    gh.on("pr", "view", out=json.dumps({"number": 1, "state": "OPEN", "baseRefName": "main", "headRefName": "feat/pr"}))
    other = tmp_path / "other"
    _push_to_main(origin, other, "one.txt")
    assert web_git_ship.ship_status(str(work))["behindBase"] == 1

    _push_to_main(origin, other, "two.txt")
    assert web_git_ship.ship_status(str(work))["behindBase"] == 1  # throttled: no second fetch
    web_git_ship._base_fetched_at.clear()
    assert web_git_ship.ship_status(str(work))["behindBase"] == 2


# ── pull / branch ────────────────────────────────────────────────────────────


def test_pull_fast_forwards(work, origin, tmp_path):
    other = _clone(origin, tmp_path / "other")
    _commit(other, "theirs.txt", "x\n", "theirs")
    _git(other, "push", "-q")

    assert web_git_ship.ship_pull(str(work)) == {"ok": True}
    assert (work / "theirs.txt").read_text(encoding="utf-8") == "x\n"


def test_pull_refuses_a_diverged_branch(work, origin, tmp_path):
    other = _clone(origin, tmp_path / "other")
    _commit(other, "theirs.txt", "x\n", "theirs")
    _git(other, "push", "-q")
    _commit(work, "ours.txt", "y\n", "ours")

    with pytest.raises(RuntimeError) as exc:
        web_git_ship.ship_pull(str(work))
    assert str(exc.value)
    assert not (work / "theirs.txt").exists()


@pytest.mark.parametrize("name", ["bad..name", "-x", "", "has space"])
def test_create_branch_rejects_invalid_names(work, name):
    with pytest.raises(RuntimeError, match="Invalid branch name"):
        web_git_ship.ship_create_branch(str(work), name)
    assert _git(work, "rev-parse", "--abbrev-ref", "HEAD").strip() == "main"


# ── PR context ───────────────────────────────────────────────────────────────


def test_pr_context_is_the_branch_vs_the_remote_default(work):
    _git(work, "switch", "-qc", "feat/ctx")
    (work / "feature.py").write_text("FEATURE_LINE = 1\n", encoding="utf-8")
    _git(work, "add", "-A")
    _git(work, "commit", "-qm", "Add feature", "-m", "Why it matters.")
    context = web_git_ship.ship_pr_context(str(work), None)
    assert "Add feature" in context["commits"] and "Why it matters." in context["commits"]
    assert "FEATURE_LINE = 1" in context["diff"]
    assert "readme.md" not in context["diff"]

    assert web_git_ship.ship_pr_context(str(work), "feat/ctx") == {"commits": "", "diff": ""}


def test_pr_context_caps_the_diff_and_honours_a_path_filter(work):
    _git(work, "switch", "-qc", "feat/big")
    (work / "big.txt").write_text("x" * 70_000 + "\n", encoding="utf-8")
    (work / ".env").write_text("PRIVATE_EXAMPLE=1\n", encoding="utf-8")
    _git(work, "add", "-A")
    _git(work, "commit", "-qm", "big")

    capped = web_git_ship.ship_pr_context(str(work), None)["diff"]
    assert "# diff truncated:" in capped and len(capped) < 61_000

    filtered = web_git_ship.ship_pr_context(str(work), None, lambda p: p.name != "big.txt")["diff"]
    assert "PRIVATE_EXAMPLE" in filtered and "x" * 100 not in filtered
    hidden = web_git_ship.ship_pr_context(str(work), None, lambda p: p.name != ".env")["diff"]
    assert "PRIVATE_EXAMPLE" not in hidden


def test_pr_context_without_a_default_branch_is_empty(tmp_path):
    repo = tmp_path / "solo"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "trunk")
    _git(repo, "config", "user.email", "t@example.com")
    _git(repo, "config", "user.name", "Test")
    _commit(repo, "a.txt", "a\n", "a")
    assert web_git_ship.ship_pr_context(str(repo), None) == {"commits": "", "diff": ""}
    # A caller-supplied base is a revision, never an option.
    sink = tmp_path / "sink"
    assert web_git_ship.ship_pr_context(str(repo), f"--output={sink}") == {"commits": "", "diff": ""}
    assert not sink.exists()


# ── gh mutations ─────────────────────────────────────────────────────────────


def test_create_pr_pushes_with_upstream_then_fills(work, origin, gh):
    _git(work, "switch", "-qc", "feat/pr")
    _commit(work, "f.txt", "f\n", "feature")
    gh.on("pr", "create", out="Creating pull request\nhttps://github.com/o/r/pull/42\n")

    assert web_git_ship.ship_create_pr(str(work), None, None, False, None) == {
        "number": 42, "url": "https://github.com/o/r/pull/42"}
    assert gh.call("pr", "create") == ["pr", "create", "--head", "feat/pr", "--fill"]
    assert _git(origin, "rev-parse", "feat/pr").strip() == _git(work, "rev-parse", "HEAD").strip()
    assert _git(work, "rev-parse", "--abbrev-ref", "@{u}").strip() == "origin/feat/pr"


def test_create_pr_passes_title_draft_and_base(work, gh):
    _git(work, "switch", "-qc", "feat/titled")
    _commit(work, "f.txt", "f\n", "feature")
    gh.on("pr", "create", out="https://github.com/o/r/pull/7\n")

    web_git_ship.ship_create_pr(str(work), "My title", None, True, "release")
    assert gh.call("pr", "create") == ["pr", "create", "--head", "feat/titled", "--title", "My title",
                                       "--body", "", "--draft", "--base", "release"]


def test_create_pr_surfaces_gh_stderr_and_needs_a_branch(work, gh):
    _git(work, "switch", "-qc", "feat/fail")
    _commit(work, "f.txt", "f\n", "feature")
    gh.on("pr", "create", rc=1, err="a pull request already exists")
    with pytest.raises(RuntimeError, match="gh pr create failed: a pull request already exists"):
        web_git_ship.ship_create_pr(str(work), None, None, False, None)

    _git(work, "checkout", "-q", "--detach")
    with pytest.raises(RuntimeError):
        web_git_ship.ship_create_pr(str(work), None, None, False, None)


def test_merge_never_deletes_the_local_branch_and_deletes_the_remote_head(work, origin, gh):
    _git(work, "switch", "-qc", "feat/merge")
    _commit(work, "f.txt", "f\n", "feature")
    _git(work, "push", "-qu", "origin", "feat/merge")
    gh.on("pr", "merge")
    gh.on("pr", "view", "5", out="feat/merge\n")

    assert web_git_ship.ship_merge_pr(str(work), 5, "squash", True) == {
        "merged": True, "branchDeleted": True, "autoMerge": False}
    merge = gh.call("pr", "merge")
    assert merge == ["pr", "merge", "5", "--squash"] and "--delete-branch" not in merge
    assert _git(origin, "branch", "--list", "feat/merge").strip() == ""
    # The local checkout survives, and the prune fetch dropped its stale tracking ref.
    assert _git(work, "rev-parse", "--abbrev-ref", "HEAD").strip() == "feat/merge"
    assert _git(work, "branch", "-r", "--list", "origin/feat/merge").strip() == ""


def test_merge_without_delete_and_a_failed_head_lookup(work, gh):
    gh.on("pr", "merge")
    assert web_git_ship.ship_merge_pr(str(work), 3, "rebase", False) == {
        "merged": True, "branchDeleted": False, "autoMerge": False}
    assert not any(c[:2] == ["pr", "view"] for c in gh.calls)

    gh.on("pr", "view", rc=1, err="not found")
    assert web_git_ship.ship_merge_pr(str(work), 3, "merge", True)["branchDeleted"] is False


def test_a_fork_pins_every_pr_command_to_its_own_repo_never_the_upstream_parent(work, origin, gh):
    # origin reads as github.com/me/fork (rewritten to the local bare repo); upstream is the parent.
    # gh alone would pick `upstream` and open the PR on someone else's public project.
    _git(work, "config", f"url.{origin}.insteadOf", "https://github.com/me/fork.git")
    _git(work, "remote", "set-url", "origin", "https://github.com/me/fork.git")
    _git(work, "remote", "add", "upstream", "https://github.com/parent/repo.git")
    _git(work, "switch", "-qc", "feat/fork")
    _commit(work, "f.txt", "f\n", "fork work")
    gh.on("auth", "status")
    gh.on("pr", "view", rc=1, err="no pull requests found")
    gh.on("pr", "create", out="https://github.com/me/fork/pull/3\n")
    gh.on("pr", "merge")
    gh.on("pr", "ready")

    web_git_ship.ship_status(str(work))
    web_git_ship.ship_create_pr(str(work), "T", "B", False, None)
    web_git_ship.ship_merge_pr(str(work), 3, "squash", False)
    web_git_ship.ship_mark_ready(str(work), 3)

    assert gh.call("pr", "view") == ["pr", "view", "feat/fork", "--repo", "me/fork", "--json", web_git_ship._PR_VIEW_FIELDS]
    assert gh.call("pr", "create")[:4] == ["pr", "create", "--repo", "me/fork"]
    assert gh.call("pr", "merge") == ["pr", "merge", "3", "--repo", "me/fork", "--squash"]
    assert gh.call("pr", "ready") == ["pr", "ready", "3", "--repo", "me/fork"]
    assert not any("parent/repo" in " ".join(c) for c in gh.calls)


def test_pr_badges_in_a_fork_ask_the_fork_not_the_upstream_parent(work, gh):
    _git(work, "remote", "set-url", "origin", "git@github.com:me/fork.git")
    _git(work, "remote", "add", "upstream", "https://github.com/parent/repo.git")
    gh.on("repo", "view", "me/fork", out="me/fork\n")
    gh.on("api", "graphql", out=json.dumps({"data": {"repository": {}}}))

    assert web_git.review_pr_list(str(work), ["feat/x"]) == {"ghReady": True, "prs": []}
    assert gh.call("repo", "view")[:3] == ["repo", "view", "me/fork"]
    assert 'owner: "me", name: "fork"' in gh.call("api", "graphql")[-1]


@pytest.mark.parametrize(("url", "repo"), [
    ("https://github.com/me/fork.git", "me/fork"),
    ("git@github.com:me/my.repo.git", "me/my.repo"),
    ("ssh://git@github.com/me/fork", "me/fork"),
    ("https://gitlab.com/me/fork.git", None),
    ("", None),
])
def test_github_repo_of(url, repo):
    assert web_git_ship.github_repo_of(url) == repo


def test_merge_failure_and_unknown_method(work, gh):
    gh.on("pr", "merge", rc=1, err="Pull request is not mergeable")
    with pytest.raises(RuntimeError, match="gh pr merge failed: Pull request is not mergeable"):
        web_git_ship.ship_merge_pr(str(work), 9, "merge", False)
    with pytest.raises(RuntimeError, match="Unknown merge method"):
        web_git_ship.ship_merge_pr(str(work), 9, "fast-forward", False)
    assert not any("fast-forward" in " ".join(c) for c in gh.calls)


def test_mark_ready(work, gh):
    gh.on("pr", "ready", "4")
    assert web_git_ship.ship_mark_ready(str(work), 4) == {"ok": True}
    gh.on("pr", "ready", "8", rc=1, err="already ready")
    with pytest.raises(RuntimeError, match="already ready"):
        web_git_ship.ship_mark_ready(str(work), 8)


def test_merge_auto_enables_auto_merge_last_and_deletes_nothing(work, origin, gh):
    _github_origin(work, origin)
    gh.on("pr", "merge")
    assert web_git_ship.ship_merge_pr(str(work), 6, "squash", True, auto=True) == {
        "merged": False, "branchDeleted": False, "autoMerge": True}
    assert gh.calls == [["pr", "merge", "6", "--repo", "me/repo", "--squash", "--auto"]]


def test_disable_auto_merge(work, origin, gh):
    _github_origin(work, origin)
    gh.on("pr", "merge", "7")
    assert web_git_ship.ship_disable_auto_merge(str(work), 7) == {"ok": True}
    assert gh.call("pr", "merge") == ["pr", "merge", "7", "--repo", "me/repo", "--disable-auto"]
    gh.on("pr", "merge", "8", rc=1, err="auto-merge is not enabled")
    with pytest.raises(RuntimeError, match="gh pr merge --disable-auto failed: auto-merge is not enabled"):
        web_git_ship.ship_disable_auto_merge(str(work), 8)


def test_publish_refuses_an_existing_origin(work, gh):
    with pytest.raises(RuntimeError, match="already has an origin remote"):
        web_git_ship.ship_publish(str(work), "repo", True)
    assert gh.calls == []


def test_publish_creates_and_reports_the_url(tmp_path, gh):
    repo = tmp_path / "fresh"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "main")
    gh.on("repo", "create", out="✓ Created repository o/fresh on GitHub\nhttps://github.com/o/fresh\n")
    assert web_git_ship.ship_publish(str(repo), "fresh", True) == {"url": "https://github.com/o/fresh"}
    assert gh.call("repo", "create") == ["repo", "create", "fresh", "--private", "--source", ".",
                                         "--remote", "origin", "--push"]


def test_publish_falls_back_to_repo_view_and_surfaces_failure(tmp_path, gh):
    repo = tmp_path / "fresh"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "main")
    gh.on("repo", "create", out="✓ Created repository o/fresh on GitHub\n")
    gh.on("repo", "view", out="https://github.com/o/fresh\n")
    assert web_git_ship.ship_publish(str(repo), "fresh", False) == {"url": "https://github.com/o/fresh"}
    assert "--public" in gh.call("repo", "create")

    gh._replies.insert(0, (["repo", "create"], 1, "", "name already exists on this account"))
    with pytest.raises(RuntimeError, match="gh repo create failed: name already exists"):
        web_git_ship.ship_publish(str(repo), "fresh", True)


# ── update branch ────────────────────────────────────────────────────────────


def _head(cwd: Path, rev: str = "HEAD") -> str:
    return _git(cwd, "rev-parse", rev).strip()


def test_update_restacks_after_a_squash_merged_parent_and_force_pushes(work, origin, tmp_path, gh):
    _github_origin(work, origin)
    _git(work, "switch", "-qc", "feat/a")
    _commit(work, "a.txt", "1\n", "a1")
    first = _head(work)
    _commit(work, "a.txt", "2\n", "a2")
    parent = _head(work)
    _git(work, "push", "-qu", "origin", "feat/a")
    _git(work, "switch", "-qc", "feat/b")
    _commit(work, "b.txt", "b\n", "b1")
    _git(work, "push", "-qu", "origin", "feat/b")
    # GitHub squash-merges feat/a: main gains ONE new commit, so a plain rebase would replay a1/a2.
    other = _clone(origin, tmp_path / "other")
    _git(other, "merge", "--squash", "origin/feat/a")
    _git(other, "commit", "-qm", "a (#1)")
    _git(other, "push", "-q", "origin", "main")
    root = _git(work, "rev-list", "--max-parents=0", "HEAD").strip()
    gh.on("pr", "list", out=json.dumps([
        {"number": 4, "headRefOid": first},       # landed too, but shallower than #1
        {"number": 1, "headRefOid": parent},
        {"number": 2, "headRefOid": root},        # already in main's history: no restack point
        {"number": 3, "headRefOid": "not-an-oid"},
    ]))

    assert web_git_ship.ship_update_branch(str(work), {}) == {
        "status": "updated", "base": "origin/main", "restackedFrom": 1, "dropped": 2, "replayed": 1,
        "pushed": True, "conflicts": []}
    assert gh.call("pr", "list") == ["pr", "list", "--repo", "me/repo", "--state", "merged", "--base", "main",
                                     "--limit", "50", "--json", "number,headRefOid"]
    assert _git(work, "log", "--format=%s", "origin/main..HEAD").split() == ["b1"]
    assert _head(work, "HEAD~1") == _head(other)
    assert _head(origin, "feat/b") == _head(work)


def test_update_rebases_onto_the_moved_base_without_a_merged_pr(work, origin, tmp_path, no_gh):
    _git(work, "switch", "-qc", "feat/x")
    _commit(work, "x.txt", "x\n", "x1")
    (work / "untracked.txt").write_text("not a blocker\n", encoding="utf-8")
    _push_to_main(origin, tmp_path / "other", "theirs.txt")

    assert web_git_ship.ship_update_branch(str(work), None) == {
        "status": "updated", "base": "origin/main", "restackedFrom": None, "dropped": 0, "replayed": 1,
        "pushed": False, "conflicts": []}
    assert (work / "theirs.txt").exists()
    assert _git(work, "log", "--format=%s", "origin/main..HEAD").split() == ["x1"]


def test_update_never_force_pushes_a_branch_that_tracks_its_base(work, origin, tmp_path, no_gh):
    # `git switch -c feat/c origin/main` tracks origin/main: a bare `push --force-with-lease`
    # would rewrite main itself.
    _git(work, "switch", "-qc", "feat/c", "origin/main")
    _commit(work, "c.txt", "c\n", "c1")
    _push_to_main(origin, tmp_path / "other", "theirs.txt")
    main_before = _head(origin, "main")

    result = web_git_ship.ship_update_branch(str(work), None)

    assert (result["status"], result["pushed"]) == ("updated", False)
    assert _head(origin, "main") == main_before


def test_update_conflicts_abort_the_rebase_and_leave_the_branch_as_it_was(work, origin, tmp_path, no_gh):
    _git(work, "switch", "-qc", "feat/c")
    _commit(work, "readme.md", "ours\n", "ours")
    before = _head(work)
    other = _clone(origin, tmp_path / "other")
    _commit(other, "readme.md", "theirs\n", "theirs")
    _git(other, "push", "-q", "origin", "main")

    result = web_git_ship.ship_update_branch(str(work), {"base": "main"})
    assert (result["status"], result["conflicts"], result["pushed"], result["base"]) == (
        "conflicts", ["readme.md"], False, "origin/main")
    assert _head(work) == before
    assert _git(work, "rev-parse", "--abbrev-ref", "HEAD").strip() == "feat/c"
    assert _git(work, "status", "--porcelain").strip() == ""
    git_dir = Path(_git(work, "rev-parse", "--absolute-git-dir").strip())
    assert not (git_dir / "rebase-merge").exists() and not (git_dir / "rebase-apply").exists()


def test_update_when_the_branch_already_contains_its_base(work, no_gh):
    _git(work, "switch", "-qc", "feat/u")
    _commit(work, "u.txt", "u\n", "u1")
    assert web_git_ship.ship_update_branch(str(work), {"base": " main "}) == {
        "status": "up-to-date", "base": "origin/main", "restackedFrom": None, "dropped": 0, "replayed": 0,
        "pushed": False, "conflicts": []}


def test_update_refuses_a_dirty_tree_or_a_detached_head(work, no_gh):
    _git(work, "switch", "-qc", "feat/d")
    (work / "readme.md").write_text("edited\n", encoding="utf-8")
    with pytest.raises(RuntimeError, match="Commit or stash your changes before updating the branch"):
        web_git_ship.ship_update_branch(str(work), {})
    assert (work / "readme.md").read_text(encoding="utf-8") == "edited\n"
    _git(work, "checkout", "-q", "--", "readme.md")

    _git(work, "checkout", "-q", "--detach")
    with pytest.raises(RuntimeError, match="Check out a branch before updating it"):
        web_git_ship.ship_update_branch(str(work), {})


@pytest.mark.parametrize(("base", "message"), [
    ("-x", "Invalid base branch"), ("bad..name", "Invalid base branch"), ("@{-1}", "Invalid base branch"),
    ("nope", "Base branch nope not found"),
])
def test_update_rejects_a_bad_base(work, no_gh, base, message):
    _git(work, "switch", "-qc", "feat/bad")
    with pytest.raises(RuntimeError, match=re.escape(message)):
        web_git_ship.ship_update_branch(str(work), {"base": base})


def test_update_without_any_base_branch(tmp_path, no_gh):
    repo = tmp_path / "solo"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "trunk")
    _git(repo, "config", "user.email", "t@example.com")
    _git(repo, "config", "user.name", "Test")
    _commit(repo, "a.txt", "a\n", "a")
    with pytest.raises(RuntimeError, match="No base branch to update from"):
        web_git_ship.ship_update_branch(str(repo), {})


# ── pure mapping ─────────────────────────────────────────────────────────────


def _run(status="COMPLETED", conclusion="SUCCESS", name="job"):
    return {"__typename": "CheckRun", "name": name, "status": status, "conclusion": conclusion, "detailsUrl": None}


def _ctx(state, context="ctx"):
    return {"__typename": "StatusContext", "context": context, "state": state, "targetUrl": "https://s"}


@pytest.mark.parametrize(("item", "state"), [
    (_run(), "success"), (_run(conclusion="NEUTRAL"), "success"), (_run(conclusion="SKIPPED"), "skipped"),
    (_run(conclusion="FAILURE"), "failure"), (_run(conclusion="CANCELLED"), "failure"),
    (_run(conclusion="TIMED_OUT"), "failure"), (_run(status="IN_PROGRESS", conclusion=None), "pending"),
    (_run(status="QUEUED", conclusion=""), "pending"),
    (_ctx("SUCCESS"), "success"), (_ctx("PENDING"), "pending"), (_ctx("EXPECTED"), "pending"),
    (_ctx("FAILURE"), "failure"), (_ctx("ERROR"), "failure"),
])
def test_each_check_maps_to_its_state(item, state):
    mapped = web_git_ship._map_checks([item])["items"][0]
    assert mapped["state"] == state
    assert mapped["url"] == ("" if item["__typename"] == "CheckRun" else "https://s")


@pytest.mark.parametrize(("rollup", "expected"), [
    ([], ("none", 0, 0, 0)),
    (None, ("none", 0, 0, 0)),
    ([_run(conclusion="SKIPPED")], ("none", 0, 0, 0)),
    ([_run(), _ctx("SUCCESS")], ("success", 2, 0, 0)),
    ([_run(), _run(status="IN_PROGRESS")], ("pending", 1, 0, 1)),
    ([_run(), _run(status="IN_PROGRESS"), _ctx("ERROR")], ("failure", 1, 1, 1)),
])
def test_rollup_state_failure_wins_then_pending_then_success(rollup, expected):
    checks = web_git_ship._map_checks(rollup)
    assert (checks["state"], checks["passed"], checks["failed"], checks["pending"]) == expected


def test_map_pr_defaults_unknown_fields():
    pr = web_git_ship._map_pr({"number": 1, "state": "MERGED", "mergeable": "UNKNOWN", "reviewDecision": ""})
    assert (pr["state"], pr["mergeable"], pr["reviewDecision"]) == ("merged", "unknown", "none")
    assert (pr["additions"], pr["deletions"], pr["changedFiles"], pr["draft"]) == (0, 0, 0, False)
    assert pr["checks"] == {"state": "none", "passed": 0, "failed": 0, "pending": 0, "items": []}
    assert web_git_ship._map_pr({"reviewDecision": "APPROVED", "mergeable": "MERGEABLE"})["reviewDecision"] == "approved"
    assert pr["autoMerge"] is False
    assert web_git_ship._map_pr({"autoMergeRequest": {"enabledAt": "2026-01-01T00:00:00Z"}})["autoMerge"] is True


def _graphql_node(branch, rollup_state):
    commit = {"statusCheckRollup": {"state": rollup_state} if rollup_state else None}
    return {"number": 1, "state": "OPEN", "isDraft": False, "isCrossRepository": False, "title": "t",
            "url": "https://github.com/o/r/pull/1", "headRefName": branch,
            "commits": {"nodes": [{"commit": commit}]}}


def test_pr_list_badges_carry_the_head_commit_checks(work, gh):
    states = {"a": "SUCCESS", "b": "FAILURE", "c": "ERROR", "d": "PENDING", "e": "EXPECTED", "f": None}
    gh.on("repo", "view", out="o/r\n")
    repository = {f"b{i}": {"nodes": [_graphql_node(branch, state)]} for i, (branch, state) in enumerate(states.items())}
    gh.on("api", "graphql", out=json.dumps({"data": {"repository": repository}}))

    result = web_git.review_pr_list(str(work), list(states))
    assert {pr["branch"]: pr["checks"] for pr in result["prs"]} == {
        "a": "success", "b": "failure", "c": "failure", "d": "pending", "e": "pending", "f": "none"}
    query = gh.call("api", "graphql")[-1]
    assert "statusCheckRollup" in query
    assert web_git._pr_payload({"headRefName": "x"})["checks"] == "none"


# ── routes ───────────────────────────────────────────────────────────────────


@pytest.fixture
def client(monkeypatch):
    from starlette.testclient import TestClient

    from hermes_cli import web_server

    monkeypatch.setattr(web_server.app.state, "auth_required", False, raising=False)
    with TestClient(web_server.app) as test_client:
        test_client.headers[web_server._SESSION_HEADER_NAME] = web_server._SESSION_TOKEN
        yield test_client


def test_routes_serve_the_ship_flow(client, work, no_gh):
    status = client.get("/api/git/ship/status", params={"path": str(work)})
    assert status.status_code == 200 and status.json()["branch"] == "main"

    created = client.post("/api/git/ship/create-branch", json={"path": str(work), "branch": "feat/route"})
    assert created.json() == {"branch": "feat/route"}
    bad = client.post("/api/git/ship/create-branch", json={"path": str(work), "branch": "bad..name"})
    assert bad.status_code == 400 and bad.json()["detail"] == "Invalid branch name"

    context = client.get("/api/git/ship/pr-context", params={"path": str(work)})
    assert context.json() == {"commits": "", "diff": ""}

    method = client.post("/api/git/ship/merge-pr", json={"path": str(work), "number": 1, "method": "octopus"})
    assert method.status_code == 422
    unpublished = client.post("/api/git/ship/publish", json={"path": str(work), "name": "x"})
    assert unpublished.status_code == 400 and "origin" in unpublished.json()["detail"]


def test_routes_serve_update_branch_and_auto_merge(client, work, gh):
    gh.on("pr", "merge")
    merged = client.post("/api/git/ship/merge-pr",
                         json={"path": str(work), "number": 2, "method": "merge", "auto": True})
    assert merged.json() == {"merged": False, "branchDeleted": False, "autoMerge": True}
    disabled = client.post("/api/git/ship/disable-auto-merge", json={"path": str(work), "number": 2})
    assert disabled.json() == {"ok": True}
    assert [c for c in gh.calls if c[:2] == ["pr", "merge"]] == [
        ["pr", "merge", "2", "--merge", "--auto"], ["pr", "merge", "2", "--disable-auto"]]

    updated = client.post("/api/git/ship/update-branch", json={"path": str(work)})
    assert updated.status_code == 200
    assert (updated.json()["status"], updated.json()["base"]) == ("up-to-date", "origin/main")
    bad = client.post("/api/git/ship/update-branch", json={"path": str(work), "base": "-x"})
    assert bad.status_code == 400 and bad.json()["detail"] == "Invalid base branch"
