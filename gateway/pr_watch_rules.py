"""The PR watcher's rules, after T3 Code's ``pullRequestWatch.ts``: pure, no I/O.

:func:`evaluate_watch` diffs one read of a watched PR against the link's stored snapshot and says
what to tell the agent; :func:`settle_verdict` decides whether a conversation whose linked PRs all
merged or closed settles now, waits, or is left alone (a chat whose ``auto_settle`` is ``never`` is
always left alone, and its closure is not recorded, so switching back to the profile's rules lets a
later pass settle it).

Watch snapshot (``link["watch"]``): ``started_at``, ``head`` (absent until the baseline read),
``failed`` (check names already told failed on this head), ``passed`` (the all-passed wake was told
on this head), ``conflicting`` (the conflict was told), ``seen`` (remark ids already told or in the
baseline) and ``wakes`` (comment-only wakes in a row).
"""
from __future__ import annotations

from dataclasses import dataclass, field

#: Comment-only wakes in a row before the watch stops (a bot reply loop).
WAKE_LIMIT = 10
#: Consecutive failed reads before the watch stops.
READ_FAILURE_LIMIT = 8
#: Seconds between watcher passes.
POLL_SECONDS = 120
_SEEN_CAP = 500
_SNIPPET = 120
_LISTED = 5


@dataclass(frozen=True)
class WatchReport:
    """What one read changed: the facts to tell the agent (empty = stay quiet), the next snapshot,
    and why the watch ends (``merged`` / ``closed`` / ``comment-limit``), if it does."""

    facts: tuple[str, ...]
    watch: dict = field(default_factory=dict)
    stop: str | None = None


def _names(checks: list[dict], state: str) -> list[str]:
    return [c.get("name") or "check" for c in checks if c.get("state") == state]


def _listed(items: list[str]) -> str:
    shown = ", ".join(items[:_LISTED])
    return shown + (f" and {len(items) - _LISTED} more" if len(items) > _LISTED else "")


def _snippet(body: str) -> str:
    text = " ".join(body.split())
    return text if len(text) <= _SNIPPET else text[: _SNIPPET - 3] + "..."


def _baseline(watch: dict, read: dict) -> dict:
    checks = read.get("checks") or []
    failed = _names(checks, "failure")
    return {**watch, "head": read.get("head") or "", "failed": failed,
            "passed": bool(checks) and not failed and not _names(checks, "pending"),
            "conflicting": read.get("mergeable") == "conflicting",
            "seen": [r["id"] for r in read.get("remarks") or ()][-_SEEN_CAP:], "wakes": 0}


def _check_facts(watch: dict, checks: list[dict], head_moved: bool) -> tuple[list[str], list[str], bool]:
    """(facts, failed names now, passed now) for the checks on this read."""
    told_failed = [] if head_moved else list(watch.get("failed") or [])
    told_passed = False if head_moved else bool(watch.get("passed"))
    failed, pending = _names(checks, "failure"), _names(checks, "pending")
    facts = []
    newly = [name for name in failed if name not in told_failed]
    if newly:
        facts.append(f"checks failed ({_listed(newly)})")
    passed = bool(checks) and not failed and not pending
    if passed and not told_passed:
        facts.append(f"all {len(checks)} {'check' if len(checks) == 1 else 'checks'} passed")
    return facts, failed, passed


def _remark_facts(watch: dict, read: dict) -> tuple[list[str], list[str]]:
    """(facts, seen ids) for comments and reviews from anyone but the PR's author."""
    seen = list(watch.get("seen") or [])
    own = (read.get("author") or "").lower()
    fresh = [r for r in read.get("remarks") or () if r["id"] not in seen]
    seen = (seen + [r["id"] for r in fresh])[-_SEEN_CAP:]
    others = [r for r in fresh if (r.get("author") or "").lower() != own]
    if not others:
        return [], seen
    lines = []
    for remark in others[:_LISTED]:
        said = _snippet(remark.get("body") or "") or remark.get("state") or "reviewed"
        lines.append(f"{remark.get('author') or 'someone'} ({remark.get('kind')}): {said}")
    noun = "comment" if len(others) == 1 else "comments"
    return [f"{len(others)} new {noun} or reviews: " + " | ".join(lines)], seen


def evaluate_watch(link: dict, read: dict) -> WatchReport:
    """Diff *read* (``hermes_cli.web_git_ship.pr_watch_read``) against *link*'s watch snapshot."""
    watch = dict(link.get("watch") or {})
    state = read.get("state")
    if state in ("merged", "closed"):
        fact = "merged" if state == "merged" else "was closed without merging"
        return WatchReport((fact,), watch, stop=state)
    if "head" not in watch:
        return WatchReport((), _baseline(watch, read))
    head = read.get("head") or watch["head"]
    head_moved = bool(watch["head"]) and head != watch["head"]
    facts, failed, passed = _check_facts(watch, read.get("checks") or [], head_moved)
    conflicting_now = read.get("mergeable") == "conflicting"
    told_conflict = not head_moved and bool(watch.get("conflicting"))
    if conflicting_now and not told_conflict:
        facts.append("has merge conflicts with its base branch")
    conflicting = told_conflict if read.get("mergeable") == "unknown" else conflicting_now
    remark_facts, seen = _remark_facts(watch, read)
    progress = head_moved or bool(facts)
    comments_only = bool(remark_facts) and not facts
    wakes = (0 if progress else int(watch.get("wakes") or 0)) + (1 if comments_only else 0)
    nxt = {**watch, "head": head, "failed": failed, "passed": passed, "conflicting": conflicting,
           "seen": seen, "wakes": wakes}
    stop = "comment-limit" if comments_only and wakes >= WAKE_LIMIT else None
    return WatchReport(tuple(facts + remark_facts), nxt, stop)


def wake_text(link: dict, facts: tuple[str, ...], stop: str | None = None) -> str:
    """The short message delivered into the conversation: ``PR #12: checks failed (lint).``"""
    head = f"PR #{link['number']}: " + "; ".join(facts) + "." if facts else f"PR #{link['number']}:"
    tail = {
        "merged": "Stopped watching it.", "closed": "Stopped watching it.",
        "comment-limit": f"Stopped watching it after {WAKE_LIMIT} comment-only updates in a row; "
                         "run /watch to watch it again.",
        "unreadable": f"Stopped watching it: GitHub could not be read {READ_FAILURE_LIMIT} times in a row. "
                      "Check it yourself, and run /watch again if it is still open.",
    }.get(stop or "")
    url = link.get("url") or f"https://github.com/{link['repo']}/pull/{link['number']}"
    return " ".join(part for part in (head, tail) if part) + f"\n{url}"


@dataclass(frozen=True)
class SettleRules:
    """``sessions.settle_on_pr_close`` (default true) and ``sessions.keep_chats_with_pr`` (default false)."""

    settle_on_pr_close: bool = True
    keep_chats_with_pr: bool = False

    @classmethod
    def from_config(cls, config: dict) -> SettleRules:
        sessions = config.get("sessions") if isinstance(config, dict) else None
        sessions = sessions if isinstance(sessions, dict) else {}
        return cls(settle_on_pr_close=sessions.get("settle_on_pr_close", True) is not False,
                   keep_chats_with_pr=sessions.get("keep_chats_with_pr", False) is True)


def settle_verdict(links: list[dict], *, settled: bool, rules: SettleRules, blockers: tuple[str, ...],
                   auto_settle: str | None = None) -> str:
    """``none`` (nothing closed to act on, or the chat's ``auto_settle`` is ``never``: left alone and
    the closure not recorded), ``handled`` (record the closure, change nothing), ``wait`` (a blocker
    holds it until a later pass) or ``settle``."""
    if not links or any(link.get("state", "open") == "open" for link in links):
        return "none"
    if all(link.get("settle_handled") for link in links) or auto_settle == "never":
        return "none"
    if settled or not rules.settle_on_pr_close or rules.keep_chats_with_pr:
        return "handled"
    return "wait" if blockers else "settle"
