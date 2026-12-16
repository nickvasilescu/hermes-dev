"""Pull requests linked to a conversation: the ``sessions.linked_prs`` JSON cell and its edits.

A link is ``{repo: "owner/name", number, url}`` plus the facts the PR watcher keeps on it: the last
``state`` it read (``open`` / ``merged`` / ``closed``), whether the conversation is ``watching`` it,
the watcher's private ``watch`` snapshot (baseline of checks, conflicts and remarks already told) and
``settle_handled`` (the merge/close was already considered for auto-settle, so a person's un-settle
afterwards sticks). Session rows show :func:`public_linked_prs`; the private keys never leave the store.

Pure: no I/O. The store applies these edits inside one write (read, edit, write back).
"""

from __future__ import annotations

import json
import re
from typing import Any, Optional

__all__ = [
    "LINK_SOURCES",
    "PR_STATES",
    "find_link",
    "link_pr",
    "parse_linked_prs",
    "parse_pr_reference",
    "public_linked_prs",
    "serialize_linked_prs",
    "set_watching",
    "unlink_pr",
]

#: How a link came to be: Desktop's ship control, the watcher's branch match, or a person/agent.
LINK_SOURCES = frozenset({"ship", "branch", "manual"})
#: The PR states a link records (``gh pr view``'s ``state``, lowercased).
PR_STATES = frozenset({"open", "merged", "closed"})

_REPO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_PR_URL = re.compile(r"^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)(?:[/?#].*)?$")
_PR_SHORT = re.compile(r"^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#(\d+)$")
_PUBLIC_KEYS = ("repo", "number", "url", "state", "watching", "source")
#: A conversation links a handful of PRs; past this the oldest links drop off.
MAX_LINKS = 20


def _valid_entry(raw: Any) -> bool:
    if not isinstance(raw, dict):
        return False
    number = raw.get("number")
    return (isinstance(raw.get("repo"), str) and bool(_REPO.match(raw["repo"]))
            and type(number) is int and number > 0)


def parse_linked_prs(raw: Any, *, cloud_workspace: bool = False) -> list[dict[str, Any]]:
    """Stored links, excluding malformed entries and old host-branch guesses on Cloud."""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw) if raw.strip() else []
        except json.JSONDecodeError:
            return []
    if not isinstance(raw, list):
        return []
    return [dict(entry) for entry in raw if _valid_entry(entry)
            and not (cloud_workspace and entry.get("source") == "branch")]


def serialize_linked_prs(entries: list[dict[str, Any]]) -> Optional[str]:
    """The cell text for *entries*; ``None`` once the last link is gone."""
    return json.dumps(entries, separators=(",", ":"), sort_keys=True) if entries else None


def public_linked_prs(raw: Any, *, cloud_workspace: bool = False) -> list[dict[str, Any]]:
    """What a session row shows: repo, number, url, state, watching, source."""
    out = []
    for entry in parse_linked_prs(raw, cloud_workspace=cloud_workspace):
        out.append({
            "repo": entry["repo"], "number": entry["number"],
            "url": entry.get("url") or f"https://github.com/{entry['repo']}/pull/{entry['number']}",
            "state": entry.get("state") if entry.get("state") in PR_STATES else "open",
            "watching": entry.get("watching") is True,
            "source": entry.get("source") if entry.get("source") in LINK_SOURCES else "manual",
        })
    return out


def parse_pr_reference(text: str, default_repo: Optional[str] = None) -> Optional[tuple[str, int]]:
    """``(repo, number)`` from a PR URL, ``owner/name#12``, or a bare number with *default_repo*."""
    value = (text or "").strip()
    for pattern in (_PR_URL, _PR_SHORT):
        match = pattern.match(value)
        if match:
            return match.group(1), int(match.group(2))
    digits = value.lstrip("#")
    if digits.isdigit() and int(digits) > 0 and default_repo and _REPO.match(default_repo):
        return default_repo, int(digits)
    return None


def find_link(entries: list[dict[str, Any]], repo: str, number: int) -> Optional[dict[str, Any]]:
    """The link for ``repo#number`` (repo compared case-insensitively, as GitHub does)."""
    wanted = repo.lower()
    return next((e for e in entries if e["repo"].lower() == wanted and e["number"] == number), None)


def link_pr(entries: list[dict[str, Any]], repo: str, number: int, *, url: str = "", source: str = "manual",
            now: float, state: str = "open") -> list[dict[str, Any]]:
    """*entries* with ``repo#number`` linked (an existing link keeps its watch, gains a url)."""
    if not _REPO.match(repo or "") or type(number) is not int or number <= 0:
        raise ValueError("a pull request link needs owner/name and a positive number")
    existing = find_link(entries, repo, number)
    if existing is not None:
        if url and not existing.get("url"):
            existing["url"] = url
        return entries
    entry = {"repo": repo, "number": number, "url": url or f"https://github.com/{repo}/pull/{number}",
             "state": state if state in PR_STATES else "open",
             "source": source if source in LINK_SOURCES else "manual", "linked_at": now, "watching": False}
    return [*entries, entry][-MAX_LINKS:]


def unlink_pr(entries: list[dict[str, Any]], repo: str, number: int) -> list[dict[str, Any]]:
    target = find_link(entries, repo, number)
    return [e for e in entries if e is not target]


def set_watching(entries: list[dict[str, Any]], repo: str, number: int, watching: bool, *,
                 now: float) -> list[dict[str, Any]]:
    """Start (fresh baseline on the next read) or stop watching a linked PR; unknown links raise."""
    target = find_link(entries, repo, number)
    if target is None:
        raise KeyError(f"{repo}#{number} is not linked to this conversation")
    if watching and target.get("state", "open") != "open":
        raise ValueError(f"{repo}#{number} is already {target.get('state')}")
    if watching and not target.get("watching"):
        target["watch"] = {"started_at": now}
    elif not watching:
        target.pop("watch", None)
    target["watching"] = bool(watching)
    return entries
