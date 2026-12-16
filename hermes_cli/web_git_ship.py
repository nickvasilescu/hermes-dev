"""Ship flow for the desktop's ship control over a remote gateway.

Mirrors the Electron ``git-ship-ops`` (status → pull / branch → PR → merge, plus publishing a
folder as a new GitHub repo) and ``git-ship-update`` (restack a branch onto its base) on the
dashboard's REST surface. Reads degrade to ``None``/empty;
mutations raise ``RuntimeError`` (the router maps it to HTTP 400). ``cwd`` is already hardened.
"""

from __future__ import annotations

import json
import re
import time
from collections.abc import Callable
from pathlib import Path
from typing import Literal

from hermes_cli._subprocess_compat import UPLOAD_PACK_ARGS, _git_argv0_unusable, harden_git_argv
from hermes_cli.web_git import (
    _GH_ERR_TAIL_CHARS,
    _GIT_TIMEOUT,
    _default_branch_name,
    _fetch_tracking_ref,
    _gh,
    _git,
    _git_line,
    _git_out,
    _git_write,
    _is_dir,
    github_repo_of,
    _ref_exists,
    _review_commit_env,
    _review_push,
    _run,
)

MergeMethod = Literal["merge", "rebase", "squash"]
_MERGE_METHODS: frozenset[str] = frozenset(("merge", "rebase", "squash"))

_PR_CONTEXT_COMMITS_MAX_CHARS = 20_000
_PR_CONTEXT_DIFF_MAX_CHARS = 60_000
_PR_VIEW_FIELDS = (
    "number,url,title,state,isDraft,baseRefName,headRefName,mergeable,reviewDecision,"
    "additions,deletions,changedFiles,statusCheckRollup,autoMergeRequest"
)
_PR_URL_NUMBER = re.compile(r"/pull/(\d+)")
_HEAD_OID = re.compile(r"[0-9a-fA-F]{7,40}")
_MERGED_PR_LOOKBACK = 50

# Status polls often; its base fetch runs at most once per (repo root, base) in this window.
_BASE_FETCH_INTERVAL_S = 300.0
_base_fetched_at: dict[tuple[str, str], float] = {}

_MERGEABLE = {"MERGEABLE": "mergeable", "CONFLICTING": "conflicting"}
_REVIEW_DECISIONS = {
    "APPROVED": "approved",
    "CHANGES_REQUESTED": "changes_requested",
    "REVIEW_REQUIRED": "review_required",
}
# StatusContext.state → check state; anything unlisted (FAILURE, ERROR) is a failure.
_STATUS_CONTEXT_STATES = {"SUCCESS": "success", "PENDING": "pending", "EXPECTED": "pending"}
# CheckRun.conclusion of a COMPLETED run; anything unlisted is a failure.
_CHECK_RUN_CONCLUSIONS = {"SUCCESS": "success", "NEUTRAL": "success", "SKIPPED": "skipped"}


# ── pure mapping ─────────────────────────────────────────────────────────────


def _map_check(item: dict) -> dict:
    """One ``statusCheckRollup`` entry (CheckRun or StatusContext) → ``HermesPrCheck``."""
    if item.get("__typename") == "StatusContext" or "context" in item:
        state = _STATUS_CONTEXT_STATES.get(str(item.get("state") or "").upper(), "failure")
        return {"name": str(item.get("context") or ""), "state": state, "url": str(item.get("targetUrl") or "")}
    if str(item.get("status") or "").upper() != "COMPLETED":
        state = "pending"
    else:
        state = _CHECK_RUN_CONCLUSIONS.get(str(item.get("conclusion") or "").upper(), "failure")
    return {"name": str(item.get("name") or ""), "state": state, "url": str(item.get("detailsUrl") or "")}


def _rollup_state(passed: int, failed: int, pending: int) -> str:
    if failed:
        return "failure"
    if pending:
        return "pending"
    return "success" if passed else "none"


def _map_checks(rollup: list | None) -> dict:
    """``statusCheckRollup`` list → ``HermesPrChecks`` (any failure wins, then pending, then success)."""
    items = [_map_check(item) for item in (rollup or []) if isinstance(item, dict)]
    counts = {state: sum(1 for i in items if i["state"] == state) for state in ("success", "failure", "pending")}
    passed, failed, pending = counts["success"], counts["failure"], counts["pending"]
    return {"state": _rollup_state(passed, failed, pending), "passed": passed, "failed": failed,
            "pending": pending, "items": items}


def _map_pr(pr: dict) -> dict:
    """``gh pr view --json`` → ``HermesShipPr``."""
    return {
        "number": int(pr.get("number") or 0),
        "url": str(pr.get("url") or ""),
        "title": str(pr.get("title") or ""),
        "state": str(pr.get("state") or "").lower(),
        "draft": bool(pr.get("isDraft")),
        "baseBranch": str(pr.get("baseRefName") or ""),
        "headBranch": str(pr.get("headRefName") or ""),
        "mergeable": _MERGEABLE.get(str(pr.get("mergeable") or "").upper(), "unknown"),
        "reviewDecision": _REVIEW_DECISIONS.get(str(pr.get("reviewDecision") or "").upper(), "none"),
        "additions": int(pr.get("additions") or 0),
        "deletions": int(pr.get("deletions") or 0),
        "changedFiles": int(pr.get("changedFiles") or 0),
        "checks": _map_checks(pr.get("statusCheckRollup")),
        "autoMerge": pr.get("autoMergeRequest") is not None,
    }


def _cap(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    return f"{text[:limit]}\n# diff truncated: {len(text) - limit} chars omitted\n"


def _tail(err: str, fallback: str) -> str:
    return err.strip()[-_GH_ERR_TAIL_CHARS:] or fallback


# ── reads ────────────────────────────────────────────────────────────────────


def _branch(cwd: str, *, run=_git) -> str | None:
    head = _git_line(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], run=run)
    return head if head and head != "HEAD" else None


def _default_ref(cwd: str, default: str | None) -> str:
    """``origin/<default>`` when that tracking ref exists, else ``<default>`` ("" without one)."""
    if not default:
        return ""
    return f"origin/{default}" if _ref_exists(cwd, f"refs/remotes/origin/{default}") else default


def _ahead_behind(cwd: str, upstream: str | None) -> tuple[int, int]:
    if not upstream:
        return 0, 0
    parts = _git_line(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]).split()
    if len(parts) != 2 or not all(p.isdigit() for p in parts):
        return 0, 0
    return int(parts[0]), int(parts[1])


def _ahead_of_default(cwd: str, branch: str | None, default: str | None) -> int:
    ref = _default_ref(cwd, default)
    if not ref or branch == default:
        return 0
    count = _git_line(cwd, ["rev-list", "--count", "--end-of-options", f"{ref}..HEAD"])
    return int(count) if count.isdigit() else 0


def _has_origin(cwd: str, *, run=_git) -> bool:
    return "origin" in _git_out(cwd, ["remote"], run=run).split()


def _valid_branch(cwd: str, name: str) -> bool:
    """A plain branch name (no option shape, no ``@{-1}`` expansion), safe inside a refspec."""
    if not name or name.startswith("-"):
        return False
    code, out, _err = _git_write(cwd, ["check-ref-format", "--branch", name])
    return code == 0 and out.strip() == name


def _refresh_base(cwd: str, base: str) -> None:
    """Best-effort fetch of ``origin/<base>``, throttled per (repo root, base)."""
    key = (_git_line(cwd, ["rev-parse", "--show-toplevel"]) or cwd, base)
    now = time.monotonic()
    last = _base_fetched_at.get(key)
    if (last is not None and now - last < _BASE_FETCH_INTERVAL_S) or not _valid_branch(cwd, base):
        return
    _base_fetched_at[key] = now
    _fetch_tracking_ref(cwd, "origin", base)


def _behind_base(cwd: str, branch: str | None, base: str | None) -> int:
    """Commits on the base ref that HEAD lacks; 0 on the base itself, detached or without one."""
    if not branch or not base or branch == base:
        return 0
    count = _git_line(cwd, ["rev-list", "--count", "--end-of-options", f"HEAD..{_default_ref(cwd, base)}"])
    return int(count) if count.isdigit() else 0


def _push_repo_args(cwd: str) -> list[str]:
    """gh's own repo pick prefers an ``upstream`` remote, so in a fork every PR command would act on
    the PARENT repo (a public PR on someone else's project). Pin gh to the repo the branch pushes to.
    The configured URL, not ``remote get-url``: an ``insteadOf`` rewrite must not hide the GitHub repo."""
    repo = github_repo_of(_git_line(cwd, ["config", "--get", "remote.origin.url"]))
    return ["--repo", repo] if repo else []


def _gh_ready(cwd: str) -> bool:
    """gh present and authenticated — and git usable, since gh reads the branch and repo with it."""
    return not _git_argv0_unusable(["git"], cwd=cwd) and _gh(cwd, ["auth", "status"])[0]


def _current_pr(cwd: str, branch: str) -> dict | None:
    ok, out, _err = _gh(cwd, ["pr", "view", branch, *_push_repo_args(cwd), "--json", _PR_VIEW_FIELDS])
    if not ok:
        return None  # no PR for this branch
    try:
        pr = json.loads(out)
    except json.JSONDecodeError:
        return None
    return _map_pr(pr) if isinstance(pr, dict) else None


def ship_status(cwd: str) -> dict | None:
    """Everything the ship control's next-step logic reads (``HermesShipStatus``); None off-repo."""
    if not _is_dir(cwd) or _git_line(cwd, ["rev-parse", "--is-inside-work-tree"]) != "true":
        return None
    branch = _branch(cwd)
    default = _default_branch_name(cwd)
    upstream = _git_line(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]) or None
    ahead, behind = _ahead_behind(cwd, upstream)
    porcelain = _git_out(cwd, ["status", "--porcelain", "--untracked-files=normal"])
    gh_ready = _gh_ready(cwd)
    has_origin = _has_origin(cwd)
    pr = _current_pr(cwd, branch) if gh_ready and branch and branch != default else None
    base = (pr or {}).get("baseBranch") or default
    if pr and has_origin and base:
        _refresh_base(cwd, base)
    return {
        "ghReady": gh_ready, "branch": branch, "defaultBranch": default, "upstream": upstream,
        "hasOrigin": has_origin, "ahead": ahead, "behind": behind,
        "aheadOfDefault": _ahead_of_default(cwd, branch, default),
        "behindBase": _behind_base(cwd, branch, base),
        "changed": sum(1 for line in porcelain.splitlines() if line.strip()),
        "pr": pr,
    }


def _branch_diff(cwd: str, rng: str, path_allowed: Callable[[Path], bool] | None) -> str:
    """``git diff <rng>``; with ``path_allowed`` (a locked deployment) only the allowed paths,
    rename pairing off so an allowed destination cannot carry an excluded source's contents."""
    if path_allowed is None:
        return _git_out(cwd, ["diff", "--end-of-options", rng])
    repo = _git_line(cwd, ["rev-parse", "--show-toplevel"])
    if not repo:
        return ""
    names = _git_out(repo, ["diff", "--no-renames", "--name-only", "-z", "--end-of-options", rng]).split("\0")
    allowed = [f":(literal){name}" for name in names if name and path_allowed(Path(repo) / name)]
    return _git_out(repo, ["diff", "--no-renames", "--end-of-options", rng, "--", *allowed]) if allowed else ""


def ship_pr_context(cwd: str, base: str | None, path_allowed: Callable[[Path], bool] | None = None) -> dict:
    """Commit log + capped diff of the branch vs its base, for drafting a PR title and body."""
    if not _is_dir(cwd):
        return {"commits": "", "diff": ""}
    ref = base or _default_ref(cwd, _default_branch_name(cwd))
    if not ref:
        return {"commits": "", "diff": ""}
    # `log`/`diff` get the no-driver flags (and log --no-show-signature) from harden_git_argv.
    commits = _git_out(cwd, ["log", "--pretty=format:%s%n%n%b", "--end-of-options", f"{ref}..HEAD"])
    diff = _branch_diff(cwd, f"{ref}...HEAD", path_allowed)
    return {"commits": commits[:_PR_CONTEXT_COMMITS_MAX_CHARS], "diff": _cap(diff, _PR_CONTEXT_DIFF_MAX_CHARS)}


# ── mutations ────────────────────────────────────────────────────────────────


def _require_git(cwd: str) -> None:
    if _git_argv0_unusable(["git"], cwd=cwd):
        raise RuntimeError("git is not available")


def _gh_ok(cwd: str, args: list[str], what: str) -> str:
    """stdout of a gh mutation; raises ``"<what> failed: <stderr tail>"``."""
    ok, out, err = _gh(cwd, args)
    if not ok:
        raise RuntimeError(f"{what} failed: {_tail(err, 'is gh installed and authenticated?')}")
    return out


def ship_pull(cwd: str) -> dict:
    """Fast-forward only; a diverged branch is refused with git's own reason."""
    _require_git(cwd)
    code, _out, err = _git_write(cwd, ["pull", "--ff-only", *UPLOAD_PACK_ARGS, "--no-recurse-submodules"])
    if code != 0:
        raise RuntimeError(_tail(err, "git pull --ff-only failed"))
    return {"ok": True}


def ship_create_branch(cwd: str, branch: str) -> dict:
    """``git switch -c``, carrying uncommitted changes onto the new branch."""
    _require_git(cwd)
    name = str(branch or "").strip()
    if not name or _git_write(cwd, ["check-ref-format", "--branch", name])[0] != 0:
        raise RuntimeError("Invalid branch name")
    code, _out, err = _git_write(cwd, ["switch", "-c", name])
    if code != 0:
        raise RuntimeError(_tail(err, f"git switch -c {name} failed"))
    return {"branch": name}


def _pr_create_args(branch: str, title: str | None, body: str | None, draft: bool, base: str | None,
                    repo_args: list[str] | None = None) -> list[str]:
    args = ["pr", "create", *(repo_args or []), "--head", branch]
    args += ["--title", title, "--body", body or ""] if title else ["--fill"]
    if draft:
        args.append("--draft")
    if base:
        args += ["--base", base]
    return args


def ship_create_pr(cwd: str, title: str | None, body: str | None, draft: bool, base: str | None) -> dict:
    """Push (setting upstream) then open a PR; no title lets gh ``--fill`` from the commits."""
    _require_git(cwd)
    branch = _branch(cwd, run=_git_write)
    if not branch:
        raise RuntimeError("Check out a branch before creating a pull request")
    _review_push(cwd)
    args = _pr_create_args(branch, (title or "").strip() or None, body, draft, base, _push_repo_args(cwd))
    out = _gh_ok(cwd, args, "gh pr create")
    url = next((line.strip() for line in reversed(out.splitlines()) if line.strip()), "")
    match = _PR_URL_NUMBER.search(url)
    return {"number": int(match.group(1)) if match else 0, "url": url}


def _delete_remote_head(cwd: str, number: int) -> bool:
    """Delete the PR's head branch on origin. Never the local branch: inside a worktree gh's
    ``--delete-branch`` would switch/delete the checkout and fail."""
    ok, out, _err = _gh(cwd, ["pr", "view", str(number), *_push_repo_args(cwd), "--json", "headRefName", "-q", ".headRefName"])
    head = out.strip() if ok else ""
    if not head or head.startswith("-"):
        return False
    return _git_write(cwd, ["push", "origin", "--delete", head])[0] == 0


def ship_merge_pr(cwd: str, number: int, method: MergeMethod, delete_branch: bool, auto: bool = False) -> dict:
    """Merge on GitHub; ``delete_branch`` then deletes the remote head (failure is not an error).
    ``auto`` enables auto-merge instead: GitHub merges once checks pass, so nothing is deleted yet."""
    if method not in _MERGE_METHODS:
        raise RuntimeError(f"Unknown merge method: {method}")
    _require_git(cwd)
    args = ["pr", "merge", str(int(number)), *_push_repo_args(cwd), f"--{method}"]
    _gh_ok(cwd, [*args, "--auto"] if auto else args, "gh pr merge")
    if auto:
        return {"merged": False, "branchDeleted": False, "autoMerge": True}
    deleted = _delete_remote_head(cwd, int(number)) if delete_branch else False
    # Best effort: drop the merged branch's tracking ref; repository hooks stay pinned (_git).
    _git(cwd, ["fetch", *UPLOAD_PACK_ARGS, "--no-recurse-submodules", "--prune", "origin"])
    return {"merged": True, "branchDeleted": deleted, "autoMerge": False}


def ship_disable_auto_merge(cwd: str, number: int) -> dict:
    """Cancel a pending auto-merge."""
    _require_git(cwd)
    _gh_ok(cwd, ["pr", "merge", str(int(number)), *_push_repo_args(cwd), "--disable-auto"],
           "gh pr merge --disable-auto")
    return {"ok": True}


def ship_mark_ready(cwd: str, number: int) -> dict:
    """Draft → ready for review."""
    _require_git(cwd)
    _gh_ok(cwd, ["pr", "ready", str(int(number)), *_push_repo_args(cwd)], "gh pr ready")
    return {"ok": True}


def ship_publish(cwd: str, name: str, private: bool) -> dict:
    """Create a GitHub repo from this folder, add it as ``origin`` and push."""
    _require_git(cwd)
    repo = str(name or "").strip()
    if not repo or repo.startswith("-"):
        raise RuntimeError("Invalid repository name")
    if _has_origin(cwd, run=_git_write):
        raise RuntimeError("This repo already has an origin remote")
    visibility = "--private" if private else "--public"
    out = _gh_ok(cwd, ["repo", "create", repo, visibility, "--source", ".", "--remote", "origin", "--push"],
                 "gh repo create")
    url = next((s for s in (line.strip() for line in reversed(out.splitlines())) if s.startswith("https://")), "")
    if not url:
        ok, view, _err = _gh(cwd, ["repo", "view", "--json", "url", "-q", ".url"])
        url = view.strip() if ok else ""
    return {"url": url}


# ── PR watch reads (gateway/pr_watch.py) ─────────────────────────────────────

_PR_WATCH_FIELDS = "number,url,state,headRefOid,author,mergeable,statusCheckRollup,reviews,comments"
_PR_WATCH_STATES = {"OPEN": "open", "MERGED": "merged", "CLOSED": "closed"}


class PrReadError(RuntimeError):
    """``gh pr view`` could not read the PR (gh missing or signed out, network, unknown PR)."""


def _remarks(pr: dict) -> list[dict]:
    """Comments and reviews as ``{id, kind, author, state, body, at}``, oldest first."""
    out = []
    for kind, key in (("comment", "comments"), ("review", "reviews")):
        for item in pr.get(key) or ():
            if not isinstance(item, dict):
                continue
            author = (item.get("author") or {}).get("login") or ""
            at = str(item.get("submittedAt") or item.get("createdAt") or "")
            out.append({"id": str(item.get("id") or f"{kind}:{author}:{at}"), "kind": kind, "author": author,
                        "state": str(item.get("state") or "").lower(), "body": str(item.get("body") or ""),
                        "at": at})
    return sorted(out, key=lambda remark: remark["at"])


def pr_watch_read(repo: str, number: int, cwd: str, *, base_env: dict | None = None) -> dict:
    """One watch read of ``repo#number``: state, head, author, mergeable, checks and remarks.
    Pinned with ``--repo`` (never gh's own pick, which prefers a fork's upstream). Raises
    :class:`PrReadError`."""
    ok, out, err = _gh(cwd, ["pr", "view", str(int(number)), "--repo", repo, "--json", _PR_WATCH_FIELDS],
                       base_env=base_env)
    if not ok:
        raise PrReadError(_tail(err, "gh pr view failed (is gh installed and signed in?)"))
    try:
        pr = json.loads(out)
    except json.JSONDecodeError as exc:
        raise PrReadError("gh pr view returned no JSON") from exc
    if not isinstance(pr, dict):
        raise PrReadError("gh pr view returned no PR")
    return {
        "state": _PR_WATCH_STATES.get(str(pr.get("state") or "").upper(), "open"),
        "head": str(pr.get("headRefOid") or ""),
        "author": str((pr.get("author") or {}).get("login") or ""),
        "url": str(pr.get("url") or ""),
        "mergeable": _MERGEABLE.get(str(pr.get("mergeable") or "").upper(), "unknown"),
        "checks": _map_checks(pr.get("statusCheckRollup"))["items"],
        "remarks": _remarks(pr),
    }


def open_pr_for_branch(cwd: str, branch: str, *, base_env: dict | None = None) -> tuple[str, int, str] | None:
    """``(repo, number, url)`` of the OPEN PR whose head is *branch* in origin's repo, else None."""
    repo = github_repo_of(_git_line(cwd, ["config", "--get", "remote.origin.url"]))
    if not repo or not branch or branch.startswith("-"):
        return None
    ok, out, _err = _gh(cwd, ["pr", "view", branch, "--repo", repo, "--json", "number,url,state"], base_env=base_env)
    if not ok:
        return None
    try:
        pr = json.loads(out)
    except json.JSONDecodeError:
        return None
    if not isinstance(pr, dict) or str(pr.get("state") or "").upper() != "OPEN" or not pr.get("number"):
        return None
    return repo, int(pr["number"]), str(pr.get("url") or "")


# ── update branch (rebase / restack onto the base) ───────────────────────────


def _count(cwd: str, rev: str) -> int:
    count = _git_line(cwd, ["rev-list", "--count", "--end-of-options", rev], run=_git_write)
    return int(count) if count.isdigit() else 0


def _is_ancestor(cwd: str, ancestor: str, rev: str) -> bool:
    return _git_write(cwd, ["merge-base", "--is-ancestor", ancestor, rev])[0] == 0


def _require_clean(cwd: str) -> None:
    code, out, err = _git_write(cwd, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"])
    if code != 0:
        raise RuntimeError(_tail(err, "git status failed"))
    if out.strip():
        raise RuntimeError("Commit or stash your changes before updating the branch")


def _update_base(cwd: str, requested: str | None) -> str:
    given = str(requested or "").strip()
    if given:
        if not _valid_branch(cwd, given):
            raise RuntimeError("Invalid base branch")
        return given
    default = _default_branch_name(cwd)
    if not default:
        raise RuntimeError("No base branch to update from")
    return default


def _update_base_ref(cwd: str, base: str) -> str:
    """The freshly fetched ``origin/<base>`` when origin has it, else the local branch."""
    if _has_origin(cwd, run=_git_write):
        _fetch_tracking_ref(cwd, "origin", base)
        if _ref_exists(cwd, f"refs/remotes/origin/{base}^{{commit}}", run=_git_write):
            return f"origin/{base}"
    if _ref_exists(cwd, f"refs/heads/{base}^{{commit}}", run=_git_write):
        return base
    raise RuntimeError(f"Base branch {base} not found")


def _merged_pr_heads(cwd: str, base: str) -> list[tuple[int, str]]:
    """(number, head oid) of PRs recently merged into ``base`` on origin's GitHub repo; [] on any gh failure."""
    repo_args = _push_repo_args(cwd)
    if not repo_args:
        return []
    ok, out, _err = _gh(cwd, ["pr", "list", *repo_args, "--state", "merged", "--base", base,
                              "--limit", str(_MERGED_PR_LOOKBACK), "--json", "number,headRefOid"])
    try:
        rows = json.loads(out) if ok else []
    except json.JSONDecodeError:
        return []
    heads = []
    for row in rows if isinstance(rows, list) else []:
        oid = str(row.get("headRefOid") or "") if isinstance(row, dict) else ""
        if _HEAD_OID.fullmatch(oid) and isinstance(row.get("number"), int):
            heads.append((row["number"], oid))
    return heads


def _restack_point(cwd: str, base: str, base_ref: str) -> tuple[int, str] | None:
    """The deepest merged-PR head this branch carries that the base does not (landed by squash or
    rebase, so its original commits would be replayed onto their own squashed copy)."""
    best: tuple[int, int, str] | None = None
    for number, oid in _merged_pr_heads(cwd, base):
        if not _is_ancestor(cwd, oid, "HEAD") or _is_ancestor(cwd, oid, base_ref):
            continue
        depth = _count(cwd, oid)
        if best is None or depth > best[0]:
            best = (depth, number, oid)
    return (best[1], best[2]) if best else None


def _rebase(cwd: str, args: list[str]) -> list[str]:
    """Run the rebase; [] on success, else abort it and return the conflicted paths. A failure with
    no conflicted path raises git's reason. Rewriting commits needs the user's identity."""
    argv = ["git", *harden_git_argv(["-c", "core.editor=true", "rebase", *args])]
    proc = _run(argv, cwd, _GIT_TIMEOUT, _review_commit_env(cwd))
    if proc is not None and proc.returncode == 0:
        return []
    names = _git_out(cwd, ["diff", "--name-only", "--diff-filter=U"], run=_git_write)
    conflicts = [line.strip() for line in names.splitlines() if line.strip()]
    _git_write(cwd, ["rebase", "--abort"])
    if not conflicts:
        raise RuntimeError(_tail(proc.stderr if proc is not None else "", "git rebase failed"))
    return conflicts


def _push_rebased(cwd: str, branch: str) -> bool:
    """Force-push (with lease) only to the branch's own copy on origin. A branch created from
    ``origin/main`` tracks main: rewriting that would rewrite the base, so it stays local."""
    upstream = _git_line(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], run=_git_write)
    if upstream != f"origin/{branch}":
        return False
    code, _out, err = _git_write(cwd, ["push", "--force-with-lease", "origin", f"refs/heads/{branch}:refs/heads/{branch}"])
    if code != 0:
        raise RuntimeError(f"git push failed: {_tail(err, 'push rejected')}")
    return True


def ship_update_branch(cwd: str, options: dict | None) -> dict:
    """Rebase the checked-out branch onto its base; after a squash-merged parent PR, replay only the
    commits after that PR's head. Conflicts abort the rebase and are reported, not raised."""
    _require_git(cwd)
    branch = _branch(cwd, run=_git_write)
    if not branch:
        raise RuntimeError("Check out a branch before updating it")
    _require_clean(cwd)
    base = _update_base(cwd, (options or {}).get("base"))
    base_ref = _update_base_ref(cwd, base)
    result = {"status": "up-to-date", "base": base_ref, "restackedFrom": None, "dropped": 0,
              "replayed": 0, "pushed": False, "conflicts": []}
    if _is_ancestor(cwd, base_ref, "HEAD"):
        return result
    point = _restack_point(cwd, base, base_ref)
    if point:
        number, oid = point
        result.update(restackedFrom=number, dropped=_count(cwd, f"{base_ref}..{oid}"),
                      replayed=_count(cwd, f"{oid}..HEAD"))
        conflicts = _rebase(cwd, ["--onto", base_ref, oid])
    else:
        result["replayed"] = _count(cwd, f"{base_ref}..HEAD")
        conflicts = _rebase(cwd, [base_ref])
    if conflicts:
        return {**result, "status": "conflicts", "conflicts": conflicts}
    return {**result, "status": "updated", "pushed": _push_rebased(cwd, branch)}
