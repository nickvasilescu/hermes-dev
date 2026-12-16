"""Host GitHub CLI boundary. No VM path, git command or CLI arguments cross it."""

import json
import os
import re
import subprocess
from urllib.parse import quote

from hermes_platform.resolver import locate_command
from terminal_backends.local import served_profile_child_env


_FIELDS = "url,state,mergedAt,headRefOid,headRefName,baseRefName,isCrossRepository,headRepositoryOwner,headRepository"


def _gh(*args: str) -> bytes:
    command = locate_command("gh").command
    if not command:
        raise ValueError("GitHub CLI is required.")
    profile = served_profile_child_env(inherit_credentials=True)
    keep = ("PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "APPDATA", "XDG_CONFIG_HOME",
            "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN")
    env = {key: profile[key] for key in keep if key in profile}
    env.update(GH_HOST="github.com", GH_PROMPT_DISABLED="1", GH_NO_UPDATE_NOTIFIER="1",
               GH_NO_EXTENSION_UPDATE_NOTIFIER="1")
    # Don't let gh infer a repository from the gateway process's working tree.
    result = subprocess.run([*command, *args], cwd=os.path.abspath(os.sep), env=env, timeout=30, check=False,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if result.returncode or len(result.stdout) > 64 * 1024:
        raise ValueError("GitHub request failed.")
    return result.stdout


def require_protected_base(target) -> None:
    """Git omits an up-to-date ref from the receive transaction, even with --atomic.

    Only the server can fence a concurrent rewrite after ref advertisement. Do not
    assume that a protected flag (or a rule with an admin bypass) supplies that fence.
    """
    branch = quote(target.base, safe="")
    policy = json.loads(_gh("api", f"repos/{target.repository}/branches/{branch}/protection"))
    if not (policy["enforce_admins"]["enabled"] is True
            and policy["allow_force_pushes"]["enabled"] is False
            and policy["allow_deletions"]["enabled"] is False):
        raise ValueError("Cloud Ship requires a protected base branch.")


def _verified_url(pr, target, head, state):
    repo = target.repository.casefold()
    owner, name = repo.split("/")
    url = pr["url"]
    if not (pr["state"] == state and bool(pr["mergedAt"]) == (state == "MERGED")
            and pr["headRefOid"] == head and pr["headRefName"] == target.branch
            and pr["baseRefName"] == target.base and pr["isCrossRepository"] is False
            and pr["headRepositoryOwner"]["login"].casefold() == owner
            and pr["headRepository"]["name"].casefold() == name
            and re.fullmatch(r"https://github\.com/" + re.escape(repo) + r"/pull/[1-9][0-9]*", url.casefold())):
        raise ValueError("Pull request identity does not match.")
    return url


def pull_url(target, head: str, *, title: str | None = None) -> str:
    """A title permits creation; otherwise only a merged PR can prove recovery."""
    state = "OPEN" if title is not None else "MERGED"
    scope = ("--repo", target.repository, "--base", target.base, "--head", target.branch)
    query = ("pr", "list", *scope, "--state", state.lower(), "--limit", "2", "--json", _FIELDS)
    rows = json.loads(_gh(*query))
    if rows == [] and title is not None:
        _gh("pr", "create", *scope, "--title", title, "--body", "Submitted from the Hermes workspace.")
        # The create response isn't proof of either the URL or the pushed SHA.
        rows = json.loads(_gh(*query))
    if not isinstance(rows, list) or len(rows) != 1:
        raise ValueError("No unique pull request.")
    return _verified_url(rows[0], target, head, state)
